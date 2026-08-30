import { chromium } from 'playwright-core';
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const EDGE_PATH =
  process.env.SYNAPSE_EDGE_PATH ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const OUT_DIR = path.resolve('test-artifacts/screenshots');
const PORT = 4173;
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

async function waitFrames(page, n = 22) {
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

async function sampleFullscreenCanvas(page) {
  return page.evaluate(() => {
    const canvases = Array.from(document.querySelectorAll('canvas')).filter(
      (c) => !c.classList.contains('synapse-ambient-canvas'),
    );
    if (!canvases.length) return { ok: false, reason: 'no canvas' };
    canvases.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    });
    const stageCanvas = canvases[0];
    const rect = stageCanvas.getBoundingClientRect();
    return {
      ok: rect.width >= 800 && rect.height >= 500,
      count: canvases.length,
      width: stageCanvas.width,
      height: stageCanvas.height,
      cssW: rect.width,
      cssH: rect.height,
    };
  });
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
  console.log('[AUDIT] Starting Vite preview server...');
  const server = spawn(
    'cmd.exe',
    ['/c', 'npx.cmd', 'vite', 'preview', '--port', String(PORT), '--host', '127.0.0.1', '--strictPort'],
    { stdio: 'pipe' },
  );

  const consoleErrors = [];
  const pageErrors = [];
  let browser = null;

  try {
    await waitForServer(URL);
    console.log('[AUDIT] Vite preview ready at', URL);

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

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      pageErrors.push(String(err));
    });

    await page.goto(URL, { waitUntil: 'networkidle' });
    await waitFrames(page, 25);
    await page.waitForTimeout(450);

    const shot = async (name) => {
      const p = path.join(OUT_DIR, name);
      await page.screenshot({ path: p });
      console.log(`[SHOT] ${name}`);
    };

    const navTo = async (id) => {
      await page.locator(`[data-nav-id="${id}"]`).first().click();
      await waitFrames(page, 14);
      await page.waitForTimeout(260);
    };

    const switchTheme = async (themeId) => {
      await navTo('settings');
      await page.locator(`[data-theme-btn="${themeId}"]`).first().click();
      await waitFrames(page, 18);
      await page.waitForTimeout(300);
    };

    // 1. DEFAULT (#5): Nous Pixel OS — Library (with live Spatial Sidebar & Library -> Big Search -> Discover -> Connections top bar)
    await shot('01-world-nous-os-library.png');

    // Switch to Discover for album/playback walkthrough
    await navTo('discover');
    await shot('01b-world-nous-os-discover.png');

    // 2. Nous Pixel OS — Album Detail + queue Play Next + Add to End so Up Next shows both sections
    const openAlb = page.getByRole('button', { name: /Open Album/i }).first();
    if (await openAlb.count()) {
      await openAlb.click();
    } else {
      await page.locator('.specimen-card').first().click();
    }
    await waitFrames(page, 16);
    await page.waitForTimeout(300);
    const playAlb = page.getByRole('button', { name: /Play Album/i }).first();
    if (await playAlb.count()) {
      await playAlb.click();
      await page.waitForTimeout(300);
      // Auto-open visualizer opened on play — press Escape to return to Album page for queue test
      await page.keyboard.press('Escape');
      await page.waitForTimeout(250);
    }
    const playNextBtn = page.locator('button[title^="Play next"]').nth(2);
    if (await playNextBtn.count()) {
      await playNextBtn.click();
      await page.waitForTimeout(150);
    }
    const addEndBtn = page.locator('button[title^="Add to end"]').nth(1);
    if (await addEndBtn.count()) {
      await addEndBtn.click();
      await page.waitForTimeout(150);
    }
    await shot('02-world-nous-os-album.png');

    // 3. Nous Pixel OS — Spotify-style inline live search dropdown (no page navigation!)
    const searchInput = page.locator('[data-nav-id="search-input"]').first();
    await searchInput.click();
    await searchInput.fill('Aphex');
    await waitFrames(page, 14);
    await page.waitForTimeout(420);
    await shot('03-world-nous-os-search.png');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);

    // 4. Nous Pixel OS — Library
    await navTo('library');
    await shot('04-world-nous-os-library-return.png');

    // 5. Nous Pixel OS — Connections (6-World Picker)
    await navTo('settings');
    await shot('05-world-nous-os-connections.png');

    // 6. World A — Art-Flood Tapestry (Discover)
    await switchTheme('art_flood');
    await navTo('discover');
    await shot('06-world-art-flood-discover.png');

    // 7. World B — WipEout / tDR Y2K (Discover)
    await switchTheme('tdr_y2k');
    await navTo('discover');
    await shot('07-world-tdr-y2k-discover.png');

    // 8. World C — Hardware Deck (Teenage Engineering × Winamp)
    await switchTheme('te_deck');
    await navTo('discover');
    await shot('08-world-te-deck-discover.png');

    // 9. World D — Acid Risograph (Light Cotton Paper)
    await switchTheme('acid_riso');
    await navTo('discover');
    await shot('09-world-acid-riso-discover.png');

    // 10. World F — Prismatic Dither (Chromatic)
    await switchTheme('prismatic');
    await navTo('discover');
    await shot('10-world-prismatic-discover.png');

    // Restore Default (#5 Nous Pixel OS) for Fullscreen Stage verification
    await switchTheme('nous_os');
    await navTo('discover');

    // 11. Fullscreen Stage (Nous Pixel OS) — Instrumental / No-Lyrics + Shader Lab
    await page.keyboard.press('f');
    await page.waitForTimeout(450);
    await waitFrames(page, 35);
    const canvasInfo = await sampleFullscreenCanvas(page);
    console.log('[VISUALIZER CANVAS]', JSON.stringify(canvasInfo));
    if (!canvasInfo.ok) {
      throw new Error(`Visualizer canvas invalid: ${JSON.stringify(canvasInfo)}`);
    }
    await page.keyboard.press('1'); // Morphogenesis
    await waitFrames(page, 30);
    await shot('11-stage-nous-os-instrumental.png');

    // Open Shader Lab drawer (C)
    await page.keyboard.press('c');
    await waitFrames(page, 25);
    await shot('12-stage-nous-os-shader-lab.png');
    await page.keyboard.press('c');

    // 13. Fullscreen Stage (Nous Pixel OS) — Word-Synced Lyrics (Nujabes Modal Soul)
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
    const modalBtn = page.locator('.synapse-main').getByText(/Modal Soul/i).locator('visible=true').first();
    if (await modalBtn.count()) {
      await modalBtn.click();
      await page.waitForTimeout(350);
      const playModal = page.getByRole('button', { name: /Play Album/i }).first();
      if (await playModal.count()) {
        await playModal.click();
        await page.waitForTimeout(450);
      }
    }
    // Auto-open visualizer already opened on playAlbum! Switch to Synaptic Fluid (3)
    await page.keyboard.press('3'); // Synaptic Fluid behind word-synced lyrics
    await waitFrames(page, 40);
    await shot('13-stage-nous-os-lyrics.png');

    // Verify Hide HUD (H) keeps Folia Monet song identity AND lyrics visible while hiding controls!
    await page.keyboard.press('h');
    await waitFrames(page, 18);
    await shot('13b-stage-hud-hidden-lyrics-visible.png');
    await page.keyboard.press('h');
    await waitFrames(page, 10);

    // 14. Fullscreen Stage in Hardware Deck (te_deck) — Lyrics + TE Floating Deck
    await page.keyboard.press('Escape');
    await switchTheme('te_deck');
    await page.keyboard.press('f');
    await page.waitForTimeout(350);
    await page.keyboard.press('2'); // Topography
    await waitFrames(page, 35);
    await shot('14-stage-te-deck.png');

    // 15. Fullscreen Stage in Prismatic Dither — Hyperbolic Lattice
    await page.keyboard.press('Escape');
    await switchTheme('prismatic');
    await page.keyboard.press('f');
    await page.waitForTimeout(350);
    await page.keyboard.press('4'); // Hyperbolic Lattice
    await waitFrames(page, 35);
    await shot('15-stage-prismatic.png');

    await browser.close();
    browser = null;

    console.log('[AUDIT] Console errors:', consoleErrors.length);
    if (consoleErrors.length) console.error(consoleErrors.join('\n'));
    console.log('[AUDIT] Page errors:', pageErrors.length);
    if (pageErrors.length) console.error(pageErrors.join('\n'));

    const failed = consoleErrors.length > 0 || pageErrors.length > 0;
    if (!failed) {
      console.log('[AUDIT] ALL 15 REAL-APP 6-WORLD SCREENSHOTS CAPTURED WITH ZERO ERRORS!');
    }
    killTree(server.pid);
    process.exit(failed ? 1 : 0);
  } catch (err) {
    console.error('[AUDIT FAILED]', err);
    if (browser) await browser.close().catch(() => {});
    killTree(server.pid);
    process.exit(1);
  }
}

run();
