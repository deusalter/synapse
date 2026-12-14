// Bundles the lab into one self-contained index.html (no server needed; open it from disk).
//   node mockups/visualizer-lab/build.mjs
import { build } from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

// A few real covers from the installed app's art cache when it exists; the lab also has a drawn one.
function sampleCovers() {
  const dir = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'SYNAPSE', 'art-cache');
  const picks = (process.env.LAB_COVERS ?? '').split(',').filter(Boolean);
  if (!fs.existsSync(dir)) return [];
  const names = picks.length
    ? picks
    : fs
        .readdirSync(dir)
        .filter((n) => n.endsWith('.img'))
        .map((n) => ({ n, size: fs.statSync(path.join(dir, n)).size }))
        .filter((f) => f.size > 40_000 && f.size < 160_000)
        .slice(0, 5)
        .map((f) => f.n);
  return names
    .filter((n) => fs.existsSync(path.join(dir, n)))
    .map((n) => {
      const buf = fs.readFileSync(path.join(dir, n));
      const mime = buf[0] === 0x89 ? 'image/png' : buf[0] === 0x52 ? 'image/webp' : 'image/jpeg';
      return `data:${mime};base64,${buf.toString('base64')}`;
    });
}

async function bundle(covers, entry = 'lab.ts') {
  const result = await build({
    entryPoints: [path.join(here, entry)],
    bundle: true,
    format: 'iife',
    target: 'es2022',
    write: false,
    minify: false,
    define: { __COVERS__: JSON.stringify(covers) },
    logLevel: 'warning',
  });
  return result.outputFiles[0].text.replace(/<\/script/g, '<\\/script');
}

function emit(templateName, outName, js) {
  const template = fs.readFileSync(path.join(here, templateName), 'utf8');
  fs.writeFileSync(path.join(here, outName), template.replace('/*__LAB_JS__*/', () => js));
  console.log(`${outName} ${(fs.statSync(path.join(here, outName)).size / 1024).toFixed(0)} KB`);
}

const covers = sampleCovers();
// index.html: the full-window lab. embed.html: a compact page for showing inline, with fewer covers.
emit('template.html', 'index.html', await bundle(covers));
emit('embed-template.html', 'embed.html', await bundle(covers.slice(1, 3)));
// engine-check.html: the app's real engine on a bare page (see engine-check.ts).
emit('engine-check-template.html', 'engine-check.html', await bundle(covers, 'engine-check.ts'));
