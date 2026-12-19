/**
 * Synapse Reproducible Frontend Performance Laboratory
 *
 * Drives the real production `dist/` bundle in Microsoft Edge (WebView2/Chromium D3D11 WebGL2)
 * via Playwright + Chrome DevTools Protocol (CDP).
 *
 * Usage:
 *   node tests/perf/bench-frontend.mjs --label=baseline
 *   node tests/perf/bench-frontend.mjs --label=iter-1 --quick
 */

import { chromium } from 'playwright-core';
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const EDGE_PATH =
  process.env.SYNAPSE_EDGE_PATH ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 4179;
const URL = `http://127.0.0.1:${PORT}/`;
const OUT_DIR = path.resolve('test-artifacts/perf');
fs.mkdirSync(OUT_DIR, { recursive: true });

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    return m ? [m[1], m[2] ?? true] : [a, true];
  })
);
const LABEL = String(args.label || 'run');
const QUICK = Boolean(args.quick);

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

async function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Preview server at ${url} did not start within ${timeoutMs}ms`);
}

function percentiles(arr) {
  if (!arr.length) return { p50: 0, p95: 0, p99: 0, max: 0, mean: 0, count: 0 };
  const s = [...arr].sort((a, b) => a - b);
  const pick = (p) => s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))];
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return {
    p50: Number(pick(0.5).toFixed(2)),
    p95: Number(pick(0.95).toFixed(2)),
    p99: Number(pick(0.99).toFixed(2)),
    max: Number(s[s.length - 1].toFixed(2)),
    mean: Number(mean.toFixed(2)),
    count: s.length,
  };
}

function auditBundle() {
  const distAssets = path.resolve('dist/assets');
  if (!fs.existsSync(distAssets)) {
    throw new Error('dist/assets does not exist — run npm.cmd run build first');
  }
  const files = fs.readdirSync(distAssets).map((name) => {
    const st = fs.statSync(path.join(distAssets, name));
    return { name, bytes: st.size };
  });
  const sum = (pred) => files.filter(pred).reduce((acc, f) => acc + f.bytes, 0);
  const cnt = (pred) => files.filter(pred).length;
  const entryJs = files.find((f) => /^index-.*\.js$/.test(f.name))?.bytes ?? 0;
  const entryCss = files.find((f) => /^index-.*\.css$/.test(f.name))?.bytes ?? 0;
  return {
    totalFiles: files.length,
    totalKB: Number((sum(() => true) / 1024).toFixed(1)),
    jsFiles: cnt((f) => f.name.endsWith('.js')),
    jsKB: Number((sum((f) => f.name.endsWith('.js')) / 1024).toFixed(1)),
    entryJsKB: Number((entryJs / 1024).toFixed(1)),
    cssFiles: cnt((f) => f.name.endsWith('.css')),
    cssKB: Number((sum((f) => f.name.endsWith('.css')) / 1024).toFixed(1)),
    entryCssKB: Number((entryCss / 1024).toFixed(1)),
    woff2Files: cnt((f) => f.name.endsWith('.woff2')),
    woff2KB: Number((sum((f) => f.name.endsWith('.woff2')) / 1024).toFixed(1)),
    woffFiles: cnt((f) => f.name.endsWith('.woff')),
    woffKB: Number((sum((f) => f.name.endsWith('.woff')) / 1024).toFixed(1)),
  };
}

async function getCdpMetrics(cdp) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  const map = {};
  for (const m of metrics) map[m.name] = m.value;
  return map;
}

/**
 * Installs a lightweight Tauri v2 IPC mock (`window.__TAURI_INTERNALS__`) that serves
 * large synthetic libraries (1k / 10k / 100k tracks & albums) and drives realistic 10Hz
 * playback state ticks (mirroring Rust's exact `synapse://playback-state` + optional `tick` contract).
 */
function buildTauriMockInitScript(opts) {
  return ({ trackCount, albumCount, queueSize, artworkMode, theme, enable10HzTicks }) => {
    const ARTISTS = [
      'Autechre', 'Boards of Canada', 'Ryuichi Sakamoto', 'Oneohtrix Point Never',
      'Nujabes', 'Aphex Twin', 'Four Tet', 'Burial', 'Floating Points', 'Arca',
      'Björk', 'Radiohead', 'Portishead', 'Flying Lotus', 'Tim Hecker', 'Fennesz',
      'Alva Noto', 'Nils Frahm', 'Lamp', 'Fishmans',
    ];
    const ADJ = [
      'Ambient', 'Nocturne', 'Kinetic', 'Spectral', 'Monolith', 'Prismatic',
      'Submerged', 'Analog', 'Fractured', 'Harmonic', 'Velvet', 'Solar',
      'Lunar', 'Static', 'Resonant', 'Modular',
    ];
    const NOUN = [
      'Horizon', 'Signal', 'Memory', 'Garden', 'Drift', 'Archive', 'Echo',
      'Circuit', 'Field', 'Geometry', 'Suite', 'Fragment', 'Pulse', 'Mirror',
    ];
    const EDITIONS = ['', '', '', ' (Deluxe Edition)', ' (Remastered)', ' [2024 Remaster]', ' (Live)'];

    const PALETTE_HEX = [
      ['#0D0F0C', '#0053FD', '#C8FF00'],
      ['#161210', '#E2A84B', '#D9381E'],
      ['#1E1612', '#E85D22', '#3B9EAA'],
      ['#111422', '#1E40AF', '#FF48B0'],
      ['#111C1B', '#0F766E', '#FFB511'],
      ['#141118', '#7C3AED', '#22D3EE'],
      ['#181512', '#DC2626', '#FACC15'],
      ['#0F172A', '#38BDF8', '#F472B6'],
    ];
    const ART_URIS = PALETTE_HEX.map(([bg, a, b], idx) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160"><rect width="160" height="160" fill="${bg}"/><circle cx="80" cy="80" r="52" fill="${a}"/><rect x="24" y="24" width="60" height="60" fill="${b}" opacity="0.82"/><text x="12" y="146" fill="#fff" font-family="monospace" font-size="11">CAT-${idx}</text></svg>`;
      return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    });

    const albums = new Array(albumCount);
    for (let i = 0; i < albumCount; i++) {
      const artist = ARTISTS[i % ARTISTS.length];
      const baseTitle = `${ADJ[i % ADJ.length]} ${NOUN[Math.floor(i / ADJ.length) % NOUN.length]} ${Math.floor(i / 2)}`;
      const ed = EDITIONS[i % EDITIONS.length];
      albums[i] = {
        id: `spotify:album:perf_${i}`,
        provider: i % 3 === 0 ? 'local' : 'spotify',
        providerId: `perf_${i}`,
        title: `${baseTitle}${ed}`,
        artistName: artist,
        artistId: `spotify:artist:${i % ARTISTS.length}`,
        artworkUrl: ART_URIS[i % ART_URIS.length],
        releaseDate: `${1996 + (i % 29)}-05-12`,
        releaseYear: 1996 + (i % 29),
        releaseType: 'album',
        trackCount: 10,
        genre: 'Electronic',
        label: 'WARP ARCHIVE',
        catalogNumber: `WRP-${100 + i}`,
        isSaved: true,
      };
    }

    const tracks = new Array(trackCount);
    for (let i = 0; i < trackCount; i++) {
      const alb = albums[i % albumCount];
      tracks[i] = {
        id: `spotify:track:perf_${i}`,
        provider: alb.provider,
        providerId: `perf_t_${i}`,
        title: `${ADJ[(i * 5) % ADJ.length]} ${NOUN[(i * 7) % NOUN.length]} #${i}`,
        artistName: alb.artistName,
        artistId: alb.artistId,
        albumTitle: alb.title,
        albumId: alb.id,
        albumArtist: alb.artistName,
        trackNumber: (i % 12) + 1,
        discNumber: 1,
        durationMs: 215000 + (i % 90) * 1000,
        artworkUrl: alb.artworkUrl,
        releaseYear: alb.releaseYear,
        bitrateKbps: 320,
        format: alb.provider === 'local' ? 'FLAC' : 'OGG',
        streamUri: `spotify:track:perf_${i}`,
        previewUrl: null,
        isrc: `USPERF${String(i).padStart(7, '0')}`,
        isFavorite: true,
        isAvailable: true,
      };
    }

    const playlists = [
      {
        id: 'local:playlist:perf-1',
        provider: 'local',
        providerId: 'perf-1',
        name: 'Massive Archive Mix',
        description: 'Synthetic large playlist',
        artworkUrl: ART_URIS[0],
        trackCount: Math.min(2000, trackCount),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        tracks: null,
      },
    ];

    const queue = tracks.slice(0, queueSize);
    const playback = {
      isPlaying: enable10HzTicks,
      isBuffering: false,
      currentTrack: queue[0] || tracks[0] || null,
      positionMs: 12000,
      durationMs: queue[0]?.durationMs || 240000,
      volume: 0.78,
      muted: false,
      shuffle: false,
      repeatMode: 'off',
      queue,
      queueIndex: 0,
      playNextCount: 0,
      shuffleMode: 'tracks',
      queueHistory: queue.slice(1, 21),
      queueUndoDepth: 0,
      audioCaptureActive: 'Local Engine',
      error: null,
      playbackPath: {
        source: 'local',
        format: 'FLAC',
        bitrateKbps: 980,
        outputDevice: 'Reference DAC',
        outputSampleRate: 48000,
        sourceSampleRate: 44100,
        reason: '',
      },
      previewAvailable: false,
    };

    const settings = {
      theme,
      sensoryLevel: 'standard',
      artworkMode,
      visualizerFamily: 'synaptic_fluid',
      visualizerPalette: 'infrared_signal',
      pixelScale: 2,
      ditherMode: 'bayer8',
      motionIntensity: 1.0,
      visualDensity: 1.0,
      chromaticOffset: 0.65,
      audioCaptureMode: 'auto',
      discordRpcEnabled: false,
      lastfmEnabled: false,
      showTranslations: false,
      showRomanization: false,
      autoOpenVisualizer: false,
      spotifyWebApiClientId: null,
      lastfmApiKey: null,
      lastfmApiSecret: null,
      discordClientId: null,
      volume: 0.78,
      albumBackdrop: 'subtle',
      albumBackdropIntensity: 0.6,
      customPalettes: {},
      customFonts: {},
      playbackPreference: 'auto',
    };

    const listeners = new Map(); // event -> Map<id, cb>
    const callbacks = new Map();
    let cbSeq = 1;
    let tickCount = 0;

    function emitEvent(event, payload) {
      const map = listeners.get(event);
      if (!map) return;
      for (const [id, fn] of map.entries()) {
        try {
          // Simulate real Tauri JSON IPC round-trip (fresh deserialized objects)
          const cloned = JSON.parse(JSON.stringify(payload));
          fn({ event, id, payload: cloned });
        } catch {}
      }
    }

    window.__SYNAPSE_PERF_MOCK__ = {
      setPlaying(playing) {
        playback.isPlaying = playing;
        emitEvent('synapse://playback-state', playback);
      },
      setTickMode(mode) {
        window.__SYNAPSE_PERF_TICK_MODE__ = mode;
      },
      emitTickNow() {
        playback.positionMs = (playback.positionMs + 100) % playback.durationMs;
        if (listeners.has('synapse://playback-tick')) {
          emitEvent('synapse://playback-tick', {
            positionMs: playback.positionMs,
            durationMs: playback.durationMs,
            isPlaying: playback.isPlaying,
            isBuffering: playback.isBuffering,
            audioCaptureActive: playback.audioCaptureActive,
            playbackPath: playback.playbackPath,
          });
        } else {
          emitEvent('synapse://playback-state', playback);
        }
        tickCount++;
      },
      switchTrack(idx) {
        const t = queue[idx % queue.length] || tracks[idx % tracks.length];
        playback.currentTrack = t;
        playback.queueIndex = idx % queue.length;
        playback.positionMs = 0;
        playback.durationMs = t.durationMs;
        emitEvent('synapse://playback-state', playback);
      },
      getTickCount: () => tickCount,
    };

    if (enable10HzTicks) {
      setInterval(() => {
        if (!playback.isPlaying) return;
        window.__SYNAPSE_PERF_MOCK__.emitTickNow();
      }, 100);
    }

    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener(event, id) {
        const map = listeners.get(event);
        if (map) map.delete(id);
      },
    };

    window.__TAURI_INTERNALS__ = {
      metadata: {
        currentWindow: { label: 'main' },
        currentWebview: { label: 'main', windowLabel: 'main' },
      },
      transformCallback(cb) {
        const id = cbSeq++;
        callbacks.set(id, cb);
        return id;
      },
      unregisterCallback(id) {
        callbacks.delete(id);
      },
      convertFileSrc(p) {
        return p;
      },
      async invoke(cmd, payload = {}) {
        if (cmd === 'plugin:event|listen') {
          const { event, handler } = payload;
          const fn = callbacks.get(handler);
          if (!listeners.has(event)) listeners.set(event, new Map());
          listeners.get(event).set(handler, fn);
          return handler;
        }
        if (cmd === 'plugin:event|unlisten') {
          const map = listeners.get(payload.event);
          if (map) map.delete(payload.eventId);
          return null;
        }
        if (cmd.startsWith('plugin:window|') || cmd.startsWith('plugin:webview|')) {
          if (cmd.endsWith('is_maximized') || cmd.endsWith('is_fullscreen')) return false;
          if (cmd.endsWith('scale_factor')) return 1;
          return null;
        }
        switch (cmd) {
          case 'get_settings':
            return { ...settings };
          case 'save_settings':
            Object.assign(settings, payload.settings || payload);
            return { ...settings };
          case 'update_settings':
            Object.assign(settings, payload.patch || payload);
            return { ...settings };
          case 'get_playback_state':
            return JSON.parse(JSON.stringify(playback));
          case 'get_saved_albums':
            return albums;
          case 'get_saved_album_alias_ids':
            return [];
          case 'get_favorite_tracks':
            return tracks;
          case 'get_playlists':
            return playlists;
          case 'get_playlist_detail':
            return { ...playlists[0], tracks: tracks.slice(0, Math.min(2000, trackCount)) };
          case 'get_local_albums':
            return albums.filter((a) => a.provider === 'local');
          case 'get_local_tracks':
            return tracks.slice(0, Math.min(5000, trackCount));
          case 'get_local_folders':
            return ['C:\\Music'];
          case 'detect_music_folders':
            return [];
          case 'get_provider_status':
            return {
              spotifyConnected: true,
              spotifyUser: 'Perf User',
              spotifyHasWebApiKey: false,
              neteaseConnected: false,
              neteaseUser: null,
              lastfmConnected: false,
              lastfmUser: null,
              lastfmPendingScrobbles: 0,
              discordConnected: false,
              smtcActive: false,
              localTrackCount: Math.floor(trackCount / 3),
              localAlbumCount: Math.floor(albumCount / 3),
              localFolders: ['C:\\Music'],
            };
          case 'discover_home':
            return {
              heroAlbums: albums.slice(0, 6),
              featuredAlbums: albums.slice(0, 12),
              newReleases: albums.slice(12, 24),
              trendingTracks: tracks.slice(0, 12),
              genres: ['Electronic', 'Ambient', 'IDM', 'Jazz'],
              shelves: [],
            };
          case 'spotify_home':
            return null;
          case 'get_listening_history':
          case 'get_measured_history':
            return [];
          case 'search_catalog': {
            const q = String(payload.query || '').toLowerCase();
            return {
              albums: albums.filter((a) => a.title.toLowerCase().includes(q) || a.artistName.toLowerCase().includes(q)).slice(0, 24),
              tracks: tracks.filter((t) => t.title.toLowerCase().includes(q) || t.artistName.toLowerCase().includes(q)).slice(0, 40),
              artists: [],
            };
          }
          case 'get_album_detail': {
            const a = albums.find((x) => x.id === payload.albumId) || albums[0];
            return { album: a, tracks: tracks.slice(0, 12), moreByArtist: albums.slice(0, 6) };
          }
          case 'get_lyrics':
            return {
              trackId: payload.track?.id || 'perf',
              source: 'synced',
              hasWordSync: true,
              hasLineSync: true,
              isInstrumental: false,
              language: 'en',
              plainText: null,
              lines: Array.from({ length: 48 }, (_, i) => ({
                startMs: i * 3500,
                endMs: (i + 1) * 3500,
                text: `Line ${i + 1} drifting through the luminous nocturnal signal field`,
                words: ['Line', `${i + 1}`, 'drifting', 'through', 'the', 'luminous', 'nocturnal', 'signal', 'field'].map((w, wi) => ({
                  text: w,
                  startMs: i * 3500 + wi * 340,
                  endMs: i * 3500 + (wi + 1) * 340,
                })),
                translation: null,
                romanization: null,
                isBackground: false,
              })),
            };
          case 'play_track':
          case 'play_album':
          case 'toggle_play_pause':
          case 'next_track':
          case 'prev_track':
          case 'seek_to':
          case 'set_volume':
          case 'toggle_mute':
            if (cmd === 'set_volume') playback.volume = payload.volume ?? playback.volume;
            if (cmd === 'toggle_play_pause') playback.isPlaying = !playback.isPlaying;
            if (cmd === 'next_track') {
              playback.queueIndex = (playback.queueIndex + 1) % queue.length;
              playback.currentTrack = queue[playback.queueIndex];
            }
            return JSON.parse(JSON.stringify(playback));
          case 'subscribe_audio_analysis':
          case 'subscribe_audio_stream':
          case 'start_audio_stream':
          case 'get_audio_settings':
          case 'list_audio_devices':
          case 'get_library_monitor_status':
            return cmd === 'list_audio_devices' ? [] : null;
          default:
            return null;
        }
      },
    };
  };
}

async function measureFrames(page, durationMs, actionFn = null) {
  await page.evaluate(() => {
    window.__PERF_FRAMES__ = [];
    window.__PERF_LONG_TASKS__ = [];
    window.__PERF_MEASURING__ = true;
    try {
      const po = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (window.__PERF_MEASURING__) window.__PERF_LONG_TASKS__.push(e.duration);
        }
      });
      po.observe({ type: 'longtask', buffered: false });
      window.__PERF_PO__ = po;
    } catch {}
    let last = performance.now();
    function step(now) {
      if (!window.__PERF_MEASURING__) return;
      window.__PERF_FRAMES__.push(now - last);
      last = now;
      requestAnimationFrame(step);
    }
    requestAnimationFrame((t) => {
      last = t;
      requestAnimationFrame(step);
    });
  });

  if (actionFn) {
    await actionFn();
  } else {
    await page.waitForTimeout(durationMs);
  }

  return page.evaluate(() => {
    window.__PERF_MEASURING__ = false;
    try {
      window.__PERF_PO__?.disconnect();
    } catch {}
    const frames = window.__PERF_FRAMES__.slice(2); // drop warmup frames
    const longTasks = window.__PERF_LONG_TASKS__;
    const dropped16 = frames.filter((d) => d > 20).length;
    const dropped33 = frames.filter((d) => d > 33.4).length;
    return { frames, longTasks, dropped16, dropped33 };
  });
}

async function run() {
  const bundle = auditBundle();
  console.log('\n======================================================================');
  console.log(`  SYNAPSE FRONTEND PERFORMANCE LABORATORY  [label: ${LABEL}]`);
  console.log('======================================================================');
  console.log('[BUNDLE]', JSON.stringify(bundle));

  const server = spawn(
    'cmd.exe',
    ['/c', 'npx.cmd', 'vite', 'preview', '--port', String(PORT), '--host', '127.0.0.1', '--strictPort'],
    { stdio: 'pipe' }
  );

  let browser = null;
  const results = { label: LABEL, timestamp: new Date().toISOString(), bundle };

  try {
    await waitForServer(URL);
    browser = await chromium.launch({
      executablePath: EDGE_PATH,
      headless: true,
      args: [
        '--use-gl=angle',
        '--use-angle=d3d11',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        '--js-flags=--expose-gc',
      ],
    });

    // ------------------------------------------------------------------
    // SCENARIO 1: Cold & Warm Startup (default browser preview, 3 reps)
    // ------------------------------------------------------------------
    {
      const coldRuns = [];
      const warmRuns = [];
      const reps = QUICK ? 2 : 3;
      for (let i = 0; i < reps; i++) {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await ctx.newPage();
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Performance.enable');
        const t0 = performance.now();
        await page.goto(URL, { waitUntil: 'load' });
        await page.waitForSelector('.synapse-main', { timeout: 15000 });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const ttiMs = performance.now() - t0;
        const m = await getCdpMetrics(cdp);
        const nav = await page.evaluate(() => {
          const n = performance.getEntriesByType('navigation')[0];
          const fcp = performance.getEntriesByName('first-contentful-paint')[0];
          return {
            dclMs: n ? n.domContentLoadedEventEnd : 0,
            fcpMs: fcp ? fcp.startTime : 0,
            domNodes: document.querySelectorAll('*').length,
          };
        });
        coldRuns.push({
          ttiMs: Number(ttiMs.toFixed(1)),
          dclMs: Number(nav.dclMs.toFixed(1)),
          fcpMs: Number(nav.fcpMs.toFixed(1)),
          domNodes: nav.domNodes,
          jsHeapMB: Number(((m.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
          scriptMs: Number(((m.ScriptDuration || 0) * 1000).toFixed(1)),
        });

        // Warm reload in same context (HTTP cache warm)
        const tw0 = performance.now();
        await page.reload({ waitUntil: 'load' });
        await page.waitForSelector('.synapse-main', { timeout: 15000 });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const warmTtiMs = performance.now() - tw0;
        const wm = await getCdpMetrics(cdp);
        warmRuns.push({
          ttiMs: Number(warmTtiMs.toFixed(1)),
          jsHeapMB: Number(((wm.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
          scriptMs: Number(((wm.ScriptDuration || 0) * 1000).toFixed(1)),
        });
        await ctx.close();
      }
      results.startup = {
        coldTtiP50Ms: percentiles(coldRuns.map((r) => r.ttiMs)).p50,
        coldFcpP50Ms: percentiles(coldRuns.map((r) => r.fcpMs)).p50,
        coldScriptP50Ms: percentiles(coldRuns.map((r) => r.scriptMs)).p50,
        warmTtiP50Ms: percentiles(warmRuns.map((r) => r.ttiMs)).p50,
        initialDomNodes: coldRuns[0].domNodes,
        initialHeapMB: coldRuns[0].jsHeapMB,
        coldRuns,
        warmRuns,
      };
      console.log('[1. STARTUP]', JSON.stringify({
        coldTtiP50Ms: results.startup.coldTtiP50Ms,
        coldFcpP50Ms: results.startup.coldFcpP50Ms,
        warmTtiP50Ms: results.startup.warmTtiP50Ms,
        domNodes: results.startup.initialDomNodes,
        heapMB: results.startup.initialHeapMB,
      }));
    }

    // ------------------------------------------------------------------
    // SCENARIO 2 & 3: Large Library Scale (1k / 10k tracks & 1k / 2k albums)
    //   - Mount time, DOM nodes, JS Heap, Rapid Scroll (4x CPU), Typing Filter (4x CPU)
    // ------------------------------------------------------------------
    {
      const scaleResults = {};
      const configs = QUICK
        ? [{ name: '10k_tracks_2k_albums', trackCount: 10000, albumCount: 2000 }]
        : [
            { name: '1k_tracks_200_albums', trackCount: 1000, albumCount: 200 },
            { name: '10k_tracks_2k_albums', trackCount: 10000, albumCount: 2000 },
          ];

      for (const cfg of configs) {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await ctx.newPage();
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Performance.enable');
        await page.addInitScript(buildTauriMockInitScript(), {
          trackCount: cfg.trackCount,
          albumCount: cfg.albumCount,
          queueSize: 100,
          artworkMode: 'raw',
          theme: 'nous_os',
          enable10HzTicks: false,
        });

        const tMount0 = performance.now();
        page.on('pageerror', (e) => console.error('[PAGEERROR]', e.message));
        page.on('console', (m) => {
          if (m.type() === 'error') console.error('[CONSOLE ERROR]', m.text());
        });
        await page.goto(URL, { waitUntil: 'load' });
        await page.waitForSelector('.synapse-main', { timeout: 30000 });
        await page.waitForSelector('.synapse-main input[placeholder*="Filter"]', { timeout: 10000 }).catch(async () => {
          const txt = await page.locator('.synapse-main').innerText().catch(() => '');
          console.log('[DEBUG .synapse-main]', txt.slice(0, 220).replace(/\s+/g, ' '));
        });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const albumsMountMs = Number((performance.now() - tMount0).toFixed(1));
        const mAlb = await getCdpMetrics(cdp);
        const albDomNodes = await page.evaluate(() => document.querySelectorAll('*').length);

        // Apply 4x CPU throttling to simulate realistic laptop / mid-tier desktop
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });

        // Rapid scroll through Saved Albums
        const albScroll = await measureFrames(page, 0, async () => {
          for (let i = 0; i < 24; i++) {
            await page.evaluate((step) => {
              const scroller = document.querySelector('.synapse-main');
              if (scroller) scroller.scrollTop = step * 320;
            }, i);
            await page.waitForTimeout(35);
          }
        });

        // Typing filter latency in Library Saved Albums (4x CPU)
        const filterInput = page.locator('.synapse-main input[placeholder*="Filter"]').first();
        const keyLatencies = [];
        if (await filterInput.count()) {
          await filterInput.click();
          const queryStr = 'autechre';
          for (const ch of queryStr) {
            const ks = performance.now();
            await page.keyboard.type(ch);
            await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
            keyLatencies.push(performance.now() - ks);
          }
          await filterInput.fill('');
          await page.waitForTimeout(150);
        }

        // Switch to Liked Tracks tab (mounts trackCount rows!)
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
        const likedTab = page.locator('.synapse-main button').filter({ hasText: /^Liked\s*\(/i }).first();
        let tracksMountMs = 0;
        let tracksDomNodes = 0;
        let tracksHeapMB = 0;
        let tracksScrollStats = null;
        if (await likedTab.count()) {
          const tt0 = performance.now();
          await likedTab.click();
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          tracksMountMs = Number((performance.now() - tt0).toFixed(1));
          const mTrk = await getCdpMetrics(cdp);
          tracksDomNodes = await page.evaluate(() => document.querySelectorAll('*').length);
          tracksHeapMB = Number(((mTrk.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2));

          await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
          const trkScroll = await measureFrames(page, 0, async () => {
            for (let i = 0; i < 24; i++) {
              await page.evaluate((step) => {
                const scroller = document.querySelector('.synapse-main');
                if (scroller) scroller.scrollTop = step * 480;
              }, i);
              await page.waitForTimeout(35);
            }
          });
          tracksScrollStats = {
            frameMs: percentiles(trkScroll.frames),
            dropped16: trkScroll.dropped16,
            dropped33: trkScroll.dropped33,
            longTaskCount: trkScroll.longTasks.length,
            maxLongTaskMs: trkScroll.longTasks.length ? Number(Math.max(...trkScroll.longTasks).toFixed(1)) : 0,
          };
        }

        scaleResults[cfg.name] = {
          albumsMountMs,
          albumsDomNodes: albDomNodes,
          albumsHeapMB: Number(((mAlb.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
          albumsScroll4x: {
            frameMs: percentiles(albScroll.frames),
            dropped16: albScroll.dropped16,
            dropped33: albScroll.dropped33,
            maxLongTaskMs: albScroll.longTasks.length ? Number(Math.max(...albScroll.longTasks).toFixed(1)) : 0,
          },
          filterTyping4xMs: percentiles(keyLatencies),
          tracksMountMs,
          tracksDomNodes,
          tracksHeapMB,
          tracksScroll4x: tracksScrollStats,
        };
        console.log(`[2. LIBRARY ${cfg.name}]`, JSON.stringify({
          albMountMs: albumsMountMs,
          albDOM: albDomNodes,
          filterP95Ms: scaleResults[cfg.name].filterTyping4xMs.p95,
          trkMountMs: tracksMountMs,
          trkDOM: tracksDomNodes,
          trkHeapMB: tracksHeapMB,
          trkScrollP95: tracksScrollStats?.frameMs.p95,
        }));
        await ctx.close();
      }
      results.largeLibrary = scaleResults;
    }

    // ------------------------------------------------------------------
    // SCENARIO 4: 10Hz Playback Ticks & 1,000-Track Queue + Rapid Track Switching
    // ------------------------------------------------------------------
    {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Performance.enable');
      await page.addInitScript(buildTauriMockInitScript(), {
        trackCount: 1000,
        albumCount: 100,
        queueSize: 1000,
        artworkMode: 'raw',
        theme: 'nous_os',
        enable10HzTicks: false,
      });

      await page.goto(URL, { waitUntil: 'load' });
      await page.waitForSelector('.synapse-main', { timeout: 20000 });
      await page.waitForTimeout(450);

      // Open QueueDrawer (Q) so both SpatialSidebar & QueueDrawer are active
      await page.keyboard.press('q');
      await page.waitForTimeout(450);
      const queueDomNodes = await page.evaluate(() => document.querySelectorAll('*').length);

      // Measure 20 explicit 10Hz playback ticks at 1x CPU (so baseline doesn't deadlock event loop!)
      const mBefore = await getCdpMetrics(cdp);
      const tickLatencies = [];
      await page.evaluate(() => window.__SYNAPSE_PERF_MOCK__.setPlaying(true));
      for (let i = 0; i < 20; i++) {
        const ts = performance.now();
        await page.evaluate(() => window.__SYNAPSE_PERF_MOCK__.emitTickNow());
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
        tickLatencies.push(performance.now() - ts);
        await page.waitForTimeout(30);
      }
      const mAfter = await getCdpMetrics(cdp);
      const scriptMsPer20Ticks = Number(((mAfter.ScriptDuration - mBefore.ScriptDuration) * 1000).toFixed(1));
      const recalcPer20Ticks = Number((mAfter.RecalcStyleCount - mBefore.RecalcStyleCount).toFixed(0));
      const layoutPer20Ticks = Number((mAfter.LayoutCount - mBefore.LayoutCount).toFixed(0));

      // Continuous rapid track switching (15 switches)
      const switchLatencies = [];
      for (let i = 1; i <= 15; i++) {
        const ts = performance.now();
        await page.evaluate((idx) => window.__SYNAPSE_PERF_MOCK__.switchTrack(idx), i);
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        switchLatencies.push(performance.now() - ts);
      }

      results.playbackQueue1k = {
        queueDomNodes,
        tickMs1x: percentiles(tickLatencies),
        scriptMsPer20Ticks,
        scriptMsPerTick: Number((scriptMsPer20Ticks / 20).toFixed(2)),
        recalcPer20Ticks,
        layoutPer20Ticks,
        trackSwitch1xMs: percentiles(switchLatencies),
      };
      console.log('[4. QUEUE 1K + 10Hz TICKS (1x CPU)]', JSON.stringify({
        dom: queueDomNodes,
        tickP50Ms: results.playbackQueue1k.tickMs1x.p50,
        tickP95Ms: results.playbackQueue1k.tickMs1x.p95,
        scriptMsPerTick: results.playbackQueue1k.scriptMsPerTick,
        recalcPer20: recalcPer20Ticks,
        switchP95Ms: results.playbackQueue1k.trackSwitch1xMs.p95,
      }));
      await ctx.close();
    }

    // ------------------------------------------------------------------
    // SCENARIO 5: Simultaneous Playback + Synced Lyrics + Fullscreen WebGL2 Visualizer
    // ------------------------------------------------------------------
    {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
      const page = await ctx.newPage();
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Performance.enable');
      await page.addInitScript(buildTauriMockInitScript(), {
        trackCount: 100,
        albumCount: 20,
        queueSize: 50,
        artworkMode: 'raw',
        theme: 'nous_os',
        enable10HzTicks: true,
      });

      await page.goto(URL, { waitUntil: 'load' });
      await page.waitForSelector('.synapse-main', { timeout: 20000 });
      await page.waitForTimeout(450);

      // Cold fullscreen open latency
      const f0 = performance.now();
      await page.keyboard.press('f');
      await page.waitForSelector('.fs-stage, canvas', { timeout: 10000 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
      const coldOpenMs = Number((performance.now() - f0).toFixed(1));

      const families = [
        { key: '1', name: 'synaptic_fluid' },
        { key: '2', name: 'event_horizon' },
        { key: '3', name: 'pulsar_ridge' },
        { key: '4', name: 'gate_run' },
        { key: '5', name: 'cover_relief' },
      ];
      const visResults = {};
      for (const fam of families) {
        await page.keyboard.press(fam.key);
        await page.waitForTimeout(350);
        const m0 = await getCdpMetrics(cdp);
        const fStats = await measureFrames(page, QUICK ? 1200 : 2000);
        const m1 = await getCdpMetrics(cdp);
        const durSec = QUICK ? 1.2 : 2.0;
        const p = percentiles(fStats.frames);
        visResults[fam.name] = {
          frameMs: p,
          fps: p.mean > 0 ? Number((1000 / p.mean).toFixed(1)) : 0,
          dropped16: fStats.dropped16,
          dropped33: fStats.dropped33,
          scriptMsPerSec: Number((((m1.ScriptDuration - m0.ScriptDuration) * 1000) / durSec).toFixed(1)),
          layoutPerSec: Number(((m1.LayoutCount - m0.LayoutCount) / durSec).toFixed(1)),
        };
      }

      // Close and reopen for warm fullscreen open latency
      await page.keyboard.press('Escape');
      await page.waitForTimeout(350);
      const fw0 = performance.now();
      await page.keyboard.press('f');
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
      const warmOpenMs = Number((performance.now() - fw0).toFixed(1));

      results.fullscreenVisualizerDpr2 = { coldOpenMs, warmOpenMs, families: visResults };
      console.log('[5. FULLSCREEN WEBGL2 + LYRICS (DPR=2)]', JSON.stringify({
        coldOpenMs,
        warmOpenMs,
        fluidFps: visResults.synaptic_fluid.fps,
        fluidP95: visResults.synaptic_fluid.frameMs.p95,
        reliefFps: visResults.cover_relief.fps,
        reliefP95: visResults.cover_relief.frameMs.p95,
        ridgeFps: visResults.pulsar_ridge.fps,
        ridgeP95: visResults.pulsar_ridge.frameMs.p95,
      }));
      await ctx.close();
    }

    // ------------------------------------------------------------------
    // SCENARIO 6: Non-Raw Dithered Artwork Grid (riso_2p on 32 albums)
    // ------------------------------------------------------------------
    {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Performance.enable');
      await page.addInitScript(buildTauriMockInitScript(), {
        trackCount: 160,
        albumCount: 32,
        queueSize: 20,
        artworkMode: 'riso_2p',
        theme: 'acid_riso',
        enable10HzTicks: false,
      });

      const t0 = performance.now();
      await page.goto(URL, { waitUntil: 'load' });
      await page.waitForSelector('.synapse-main', { timeout: 20000 });
      const fStats = await measureFrames(page, 2500);
      const totalMs = Number((performance.now() - t0).toFixed(1));
      const m = await getCdpMetrics(cdp);
      results.ditheredArtworkRiso = {
        totalMs,
        frameMs: percentiles(fStats.frames),
        longTaskCount: fStats.longTasks.length,
        maxLongTaskMs: fStats.longTasks.length ? Number(Math.max(...fStats.longTasks).toFixed(1)) : 0,
        totalLongTaskMs: Number(fStats.longTasks.reduce((a, b) => a + b, 0).toFixed(1)),
        jsHeapMB: Number(((m.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
      };
      console.log('[6. RISO_2P DITHER 32 CARDS]', JSON.stringify(results.ditheredArtworkRiso));
      await ctx.close();
    }

    // ------------------------------------------------------------------
    // SCENARIO 7: Idle Resource Consumption (Paused 4s window)
    // ------------------------------------------------------------------
    {
      const idleResults = {};
      for (const theme of ['nous_os', 'art_flood', 'tdr_y2k']) {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await ctx.newPage();
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Performance.enable');
        await page.addInitScript(buildTauriMockInitScript(), {
          trackCount: 100,
          albumCount: 24,
          queueSize: 24,
          artworkMode: 'raw',
          theme,
          enable10HzTicks: false,
        });
        await page.goto(URL, { waitUntil: 'load' });
        await page.waitForSelector('.synapse-main', { timeout: 20000 });
        await page.waitForTimeout(1500); // settle startup animations

        // Instrument rAF calls/sec while completely idle (paused, no mouse movement)
        await page.evaluate(() => {
          window.__RAF_COUNT__ = 0;
          const orig = window.requestAnimationFrame.bind(window);
          window.__ORIG_RAF__ = orig;
          window.requestAnimationFrame = (cb) => {
            window.__RAF_COUNT__++;
            return orig(cb);
          };
        });
        const m0 = await getCdpMetrics(cdp);
        const idleDurMs = QUICK ? 2500 : 4000;
        await page.waitForTimeout(idleDurMs);
        const m1 = await getCdpMetrics(cdp);
        const rafCalls = await page.evaluate(() => {
          window.requestAnimationFrame = window.__ORIG_RAF__;
          return window.__RAF_COUNT__;
        });
        const sec = idleDurMs / 1000;
        idleResults[theme] = {
          rafPerSec: Number((rafCalls / sec).toFixed(1)),
          scriptMsPerSec: Number((((m1.ScriptDuration - m0.ScriptDuration) * 1000) / sec).toFixed(2)),
          taskMsPerSec: Number((((m1.TaskDuration - m0.TaskDuration) * 1000) / sec).toFixed(2)),
          recalcPerSec: Number(((m1.RecalcStyleCount - m0.RecalcStyleCount) / sec).toFixed(1)),
          layoutPerSec: Number(((m1.LayoutCount - m0.LayoutCount) / sec).toFixed(1)),
        };
        await ctx.close();
      }
      results.idlePaused = idleResults;
      console.log('[7. IDLE PAUSED RESOURCE BURN]', JSON.stringify(idleResults));
    }

    // ------------------------------------------------------------------
    // SCENARIO 8: Prolonged Session Memory Stability
    // ------------------------------------------------------------------
    {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Performance.enable');
      await cdp.send('HeapProfiler.enable');
      await page.addInitScript(buildTauriMockInitScript(), {
        trackCount: 1000,
        albumCount: 200,
        queueSize: 200,
        artworkMode: 'raw',
        theme: 'nous_os',
        enable10HzTicks: false,
      });

      await page.goto(URL, { waitUntil: 'load' });
      await page.waitForSelector('.synapse-main', { timeout: 20000 });
      await page.waitForTimeout(500);
      await cdp.send('HeapProfiler.collectGarbage');
      const mStart = await getCdpMetrics(cdp);
      const domStart = await page.evaluate(() => document.querySelectorAll('*').length);

      const cycles = QUICK ? 3 : 6;
      for (let c = 0; c < cycles; c++) {
        for (const nav of ['discover', 'library', 'settings']) {
          const btn = page.locator(`[data-nav-id="${nav}"]`).first();
          if (await btn.count()) {
            await btn.click();
            await page.waitForTimeout(120);
          }
        }
        await page.evaluate((idx) => window.__SYNAPSE_PERF_MOCK__.switchTrack(idx * 5), c + 1);
        await page.keyboard.press('f');
        await page.waitForTimeout(250);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(200);
      }

      await page.locator('[data-nav-id="library"]').first().click();
      await page.waitForTimeout(300);
      await cdp.send('HeapProfiler.collectGarbage');
      await page.waitForTimeout(150);
      await cdp.send('HeapProfiler.collectGarbage');
      const mEnd = await getCdpMetrics(cdp);
      const domEnd = await page.evaluate(() => document.querySelectorAll('*').length);

      results.memoryStability = {
        startHeapMB: Number(((mStart.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
        endHeapMB: Number(((mEnd.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
        heapDeltaMB: Number((((mEnd.JSHeapUsedSize || 0) - (mStart.JSHeapUsedSize || 0)) / (1024 * 1024)).toFixed(2)),
        startDomNodes: domStart,
        endDomNodes: domEnd,
        domDelta: domEnd - domStart,
      };
      console.log('[8. MEMORY STABILITY]', JSON.stringify(results.memoryStability));
      await ctx.close();
    }

    const outPath = path.join(OUT_DIR, `frontend-${LABEL}.json`);
    fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
    console.log(`\n[SAVED] ${outPath}\n`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    killTree(server.pid);
  }
}

run().catch((err) => {
  console.error('[PERF BENCH FAILED]', err);
  process.exit(1);
});
