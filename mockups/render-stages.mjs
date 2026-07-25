import { chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const EDGE_PATH =
  process.env.SYNAPSE_EDGE_PATH ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const ROOT = path.resolve('.');
const OUT_DIR = path.resolve('test-artifacts/mockups/stages');
fs.mkdirSync(OUT_DIR, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const TARGETS = [
  { file: 'stage-a.html', prefix: 'A' },
  { file: 'stage-b.html', prefix: 'B' },
  { file: 'stage-c.html', prefix: 'C' },
  { file: 'stage-d.html', prefix: 'D' },
  { file: 'stage-e.html', prefix: 'E' },
  { file: 'stage-f.html', prefix: 'F' },
];

const server = http.createServer((req, res) => {
  const cleanUrl = (req.url || '/').split('?')[0];
  if (cleanUrl === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  const filePath = path.join(ROOT, cleanUrl);
  if (!filePath.startsWith(ROOT) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

async function run() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/mockups`;
  console.log('[STAGES] Serving at', baseUrl);

  const browser = await chromium.launch({
    executablePath: EDGE_PATH,
    headless: true,
    args: ['--use-gl=angle', '--use-angle=d3d11', '--enable-webgl', '--ignore-gpu-blocklist'],
  });

  const errors = [];
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });

    for (const t of TARGETS) {
      const fullPath = path.join(ROOT, 'mockups', t.file);
      if (!fs.existsSync(fullPath)) {
        console.warn('[SKIP] Missing', t.file);
        continue;
      }
      await page.goto(`${baseUrl}/${t.file}`, { waitUntil: 'networkidle' });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(400);

      for (const mode of ['lyrics', 'instrumental']) {
        await page.evaluate((m) => {
          if (typeof window.showMode === 'function') window.showMode(m);
        }, mode);
        await page.waitForTimeout(300);
        const outName = `${t.prefix}-stage-${mode}.png`;
        await page.screenshot({ path: path.join(OUT_DIR, outName) });
        console.log('[SHOT]', outName);
      }
    }
  } finally {
    await browser.close();
    server.close();
  }

  console.log('[STAGES] Total errors:', errors.length);
  if (errors.length) console.error(errors.join('\n'));
  process.exit(errors.length > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  server.close();
  process.exit(1);
});
