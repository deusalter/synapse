// Shared procedural Bayer-dither engine + 16 rich album covers + realistic catalog data
(function () {
  const BAYER8 = [
     0, 32,  8, 40,  2, 34, 10, 42,
    48, 16, 56, 24, 50, 18, 58, 26,
    12, 44,  4, 36, 14, 46,  6, 38,
    60, 28, 52, 20, 62, 30, 54, 22,
     3, 35, 11, 43,  1, 33,  9, 41,
    51, 19, 59, 27, 49, 17, 57, 25,
    15, 47,  7, 39, 13, 45,  5, 37,
    63, 31, 55, 23, 61, 29, 53, 21,
  ];

  function hash2(x, y, seed) {
    let n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453123;
    return n - Math.floor(n);
  }
  function vnoise(x, y, seed) {
    const ix = Math.floor(x), iy = Math.floor(y);
    const fx = x - ix, fy = y - iy;
    const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
    const a = hash2(ix, iy, seed), b = hash2(ix + 1, iy, seed);
    const c = hash2(ix, iy + 1, seed), d = hash2(ix + 1, iy + 1, seed);
    return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
  }
  function fbm(x, y, seed) {
    let v = 0, a = 0.5;
    for (let i = 0; i < 4; i++) {
      v += a * vnoise(x, y, seed + i * 19.3);
      x *= 2.02; y *= 2.02; a *= 0.5;
    }
    return v;
  }
  function hexRgb(hex) {
    const n = parseInt(hex.replace('#', ''), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  /** Renders a crisp Nous-style coarse-pixelated 8x8 Bayer-dithered polychrome canvas */
  function paintBayerBg(canvas, paletteHexes, pixelSize = 4, seed = 1.7) {
    const cssW = canvas.clientWidth || 1440;
    const cssH = canvas.clientHeight || 900;
    const gw = Math.ceil(cssW / pixelSize);
    const gh = Math.ceil(cssH / pixelSize);
    canvas.width = gw;
    canvas.height = gh;
    canvas.style.imageRendering = 'pixelated';
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(gw, gh);
    const pal = paletteHexes.map(hexRgb);
    const nPal = pal.length;

    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        const nx = (x / gw) * 3.4;
        const ny = (y / gh) * 2.2;
        const warpX = fbm(nx + 1.2, ny - 0.7, seed) * 1.4;
        const warpY = fbm(nx - 2.1, ny + 1.8, seed + 5.1) * 1.4;
        let val = fbm(nx + warpX, ny + warpY, seed + 11.4);
        val = Math.max(0, Math.min(0.999, (val - 0.14) * 1.38));

        const b = (BAYER8[((y & 7) << 3) | (x & 7)] + 0.5) / 64.0;
        const scaled = val * (nPal - 1);
        const lo = Math.floor(scaled);
        const hi = Math.min(nPal - 1, lo + 1);
        const frac = scaled - lo;
        const col = frac > b ? pal[hi] : pal[lo];

        const idx = (y * gw + x) * 4;
        img.data[idx] = col[0];
        img.data[idx + 1] = col[1];
        img.data[idx + 2] = col[2];
        img.data[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  const ALBUMS = [
    { id: 'geogaddi', title: 'Geogaddi', artist: 'Boards of Canada', year: 2002, label: 'Warp Records', tracks: 23, dur: '66 min', genre: 'IDM / Hauntology', source: 'Spotify', colors: ['#d84a1e', '#e88b26', '#1b1714', '#f2dcb8', '#2a7c7c'] },
    { id: 'vdc', title: 'Velocity : Design : Comfort', artist: 'Sweet Trip', year: 2003, label: 'Darla Records', tracks: 12, dur: '73 min', genre: 'Glitch Pop / Shoegaze', source: 'Local', colors: ['#ff4fa3', '#1de9d8', '#14112b', '#ffea47', '#fff6ec'] },
    { id: 'lp5', title: 'LP5', artist: 'Autechre', year: 1998, label: 'Warp Records', tracks: 11, dur: '53 min', genre: 'IDM / Generative', source: 'Deezer', colors: ['#12131c', '#2957ff', '#c8ff2e', '#f5f2ea', '#ff4929'] },
    { id: 'modal', title: 'Modal Soul', artist: 'Nujabes', year: 2005, label: 'Hydeout Productions', tracks: 14, dur: '56 min', genre: 'Jazz Hop', source: 'NetEase', colors: ['#143536', '#e64c65', '#f2b705', '#f5ebd6', '#218c8d'] },
    { id: 'async', title: 'async · 異次元', artist: '坂本龍一 (Ryuichi Sakamoto)', year: 2017, label: 'Milan / Commmons', tracks: 14, dur: '65 min', genre: 'Modern Classical', source: 'NetEase', colors: ['#161412', '#c83e2b', '#d9a74a', '#efe8dc', '#4b463f'] },
    { id: 'saw85', title: 'Selected Ambient Works 85-92', artist: 'Aphex Twin', year: 1992, label: 'Apollo / R&S', tracks: 13, dur: '74 min', genre: 'Ambient Techno', source: 'Spotify', colors: ['#e8e6de', '#121311', '#9be622', '#52574f', '#242724'] },
    { id: 'untrue', title: 'Untrue', artist: 'Burial', year: 2007, label: 'Hyperdub', tracks: 13, dur: '50 min', genre: 'UK Garage / Dubstep', source: 'Spotify', colors: ['#0e1116', '#465466', '#9bb0c4', '#dce6ee', '#1f2833'] },
    { id: 'replica', title: 'Replica', artist: 'Oneohtrix Point Never', year: 2011, label: 'Software', tracks: 10, dur: '34 min', genre: 'Plunderphonics', source: 'Local', colors: ['#ebe6dc', '#181818', '#ff3d2e', '#70706c', '#c9c2b2'] },
    { id: 'longseason', title: 'Long Season', artist: 'Fishmans', year: 1996, label: 'Polydor Japan', tracks: 5, dur: '35 min', genre: 'Dream Pop / Dub', source: 'NetEase', colors: ['#1a3d2b', '#52b86d', '#e8f5a2', '#f7f5ee', '#122229'] },
    { id: 'homogenic', title: 'Homogenic', artist: 'Björk', year: 1997, label: 'One Little Indian', tracks: 10, dur: '43 min', genre: 'Art Pop / Electronic', source: 'Spotify', colors: ['#9e1c2b', '#17254d', '#f0c473', '#f7ece1', '#3876b8'] },
    { id: 'fuzao', title: '浮躁 (Fuzao)', artist: '王菲 (Faye Wong)', year: 1996, label: 'Cinepoly', tracks: 10, dur: '38 min', genre: 'Dream Pop', source: 'NetEase', colors: ['#171324', '#ff4791', '#4be3ff', '#f7f2eb', '#783dff'] },
    { id: 'tender', title: 'Tender Buttons', artist: 'Broadcast', year: 2005, label: 'Warp Records', tracks: 14, dur: '39 min', genre: 'Avant-Pop', source: 'Local', colors: ['#efe9db', '#e63928', '#2249b5', '#151517', '#d1c7b2'] },
    { id: 'rounds', title: 'Rounds', artist: 'Four Tet', year: 2003, label: 'Domino', tracks: 10, dur: '45 min', genre: 'Folktronica', source: 'Spotify', colors: ['#2b1d14', '#e06d35', '#f2d06b', '#5ea683', '#f4ede1'] },
    { id: 'kicki', title: 'KiCk i', artist: 'Arca', year: 2020, label: 'XL Recordings', tracks: 12, dur: '38 min', genre: 'Deconstructed Club', source: 'Spotify', colors: ['#140c18', '#ff2e63', '#c0d6df', '#7d3cff', '#f5f5f7'] },
    { id: 'endtroducing', title: 'Endtroducing.....', artist: 'DJ Shadow', year: 1996, label: 'Mo’ Wax', tracks: 13, dur: '63 min', genre: 'Instrumental Hip-Hop', source: 'Local', colors: ['#1f1c18', '#7d6b53', '#c9b38c', '#e6dbc5', '#3d3326'] },
    { id: 'mhtrtc', title: 'Music Has the Right to Children', artist: 'Boards of Canada', year: 1998, label: 'Warp / Skam', tracks: 18, dur: '70 min', genre: 'IDM / Downtempo', source: 'Spotify', colors: ['#2f7d76', '#8ec4b8', '#f2e8cf', '#d97e48', '#1d3b3a'] },
  ];

  const TRACKLIST_VDC = [
    { n: 1, title: 'Tekka', dur: '3:08', fmt: 'FLAC · 24bit' },
    { n: 2, title: 'Dsco', dur: '3:11', fmt: 'FLAC · 24bit', fav: true },
    { n: 3, title: 'Velocity', dur: '8:34', fmt: 'FLAC · 24bit', playing: true, fav: true },
    { n: 4, title: 'Fruitcake and Cookies', dur: '7:58', fmt: 'FLAC · 24bit' },
    { n: 5, title: 'Sept', dur: '8:26', fmt: 'FLAC · 24bit', fav: true },
    { n: 6, title: 'Pro : Lov : Ad', dur: '5:46', fmt: 'FLAC · 24bit' },
    { n: 7, title: 'Design : 1', dur: '3:32', fmt: 'FLAC · 24bit' },
    { n: 8, title: 'International', dur: '10:21', fmt: 'FLAC · 24bit', fav: true },
    { n: 9, title: 'Dedicated', dur: '5:50', fmt: 'FLAC · 24bit' },
    { n: 10, title: 'Chocolate Matter', dur: '4:03', fmt: 'FLAC · 24bit', fav: true },
    { n: 11, title: 'To All the Dancers of the World, a Round Form of Fantasy', dur: '6:18', fmt: 'FLAC · 24bit' },
    { n: 12, title: 'Design : 2 : 3', dur: '6:17', fmt: 'FLAC · 24bit' },
  ];

  const coverCache = new Map();

  /** Generates a rich, textured, artistically distinct procedural album cover data URL */
  function coverDataUrl(albumId, size = 320) {
    const key = `${albumId}_${size}`;
    if (coverCache.has(key)) return coverCache.get(key);
    const alb = ALBUMS.find((a) => a.id === albumId) || ALBUMS[0];
    const c = document.createElement('canvas');
    c.width = size; c.height = size;
    const ctx = c.getContext('2d');
    const [c0, c1, c2, c3, c4] = alb.colors;
    const seed = albumId.split('').reduce((s, ch, i) => s + ch.charCodeAt(0) * (i + 3), 17);

    // Base richly dithered organic gradient/field
    const cell = Math.max(2, Math.round(size / 96));
    const gw = Math.ceil(size / cell);
    const gh = Math.ceil(size / cell);
    const off = document.createElement('canvas');
    off.width = gw; off.height = gh;
    const octx = off.getContext('2d');
    const img = octx.createImageData(gw, gh);
    const pal = alb.colors.map(hexRgb);

    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        const u = x / gw, v = y / gh;
        const cx = u - 0.5, cy = v - 0.5;
        const r = Math.hypot(cx, cy);
        const ang = Math.atan2(cy, cx);
        let f = fbm(u * 3.1 + Math.cos(ang + seed) * 0.35, v * 3.1 + Math.sin(ang) * 0.35, seed * 0.13);
        if (seed % 3 === 0) f = Math.abs(Math.sin(r * 9.5 + f * 3.2));
        else if (seed % 3 === 1) f = (f * 0.72 + (1 - r) * 0.42);
        else f = (f * 0.65 + u * 0.35 + Math.sin(v * 8) * 0.08);
        f = Math.max(0, Math.min(0.999, f));
        const b = (BAYER8[((y & 7) << 3) | (x & 7)] + 0.5) / 64;
        const s = f * (pal.length - 1);
        const lo = Math.floor(s), hi = Math.min(pal.length - 1, lo + 1);
        const col = (s - lo) > b ? pal[hi] : pal[lo];
        const i = (y * gw + x) * 4;
        img.data[i] = col[0]; img.data[i + 1] = col[1]; img.data[i + 2] = col[2]; img.data[i + 3] = 255;
      }
    }
    octx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, 0, 0, size, size);
    ctx.imageSmoothingEnabled = true;

    // Distinct graphic artwork motif per album
    ctx.save();
    if (albumId === 'geogaddi') {
      // Kaleidoscopic burnt-orange & black sunburst prism
      ctx.translate(size / 2, size / 2);
      for (let i = 0; i < 12; i++) {
        ctx.rotate(Math.PI / 6);
        ctx.fillStyle = i % 2 === 0 ? c0 : c1;
        ctx.globalAlpha = 0.85;
        ctx.beginPath();
        ctx.moveTo(0, 0); ctx.lineTo(size * 0.44, -size * 0.09); ctx.lineTo(size * 0.44, size * 0.09);
        ctx.closePath(); ctx.fill();
      }
      ctx.globalAlpha = 1;
      ctx.fillStyle = c2;
      ctx.beginPath(); ctx.arc(0, 0, size * 0.14, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = c3; ctx.lineWidth = size * 0.015;
      ctx.beginPath(); ctx.arc(0, 0, size * 0.27, 0, Math.PI * 2); ctx.stroke();
    } else if (albumId === 'vdc') {
      // Glitch-pop chromatic layered ribbons & floating orb
      ctx.fillStyle = c2; ctx.globalAlpha = 0.45;
      ctx.fillRect(0, size * 0.16, size, size * 0.68);
      ctx.globalAlpha = 0.92;
      for (let i = 0; i < 7; i++) {
        ctx.fillStyle = i % 2 === 0 ? c0 : c1;
        ctx.fillRect(size * (0.08 + i * 0.06), size * (0.12 + i * 0.1), size * 0.56, size * 0.055);
      }
      ctx.fillStyle = c3;
      ctx.beginPath(); ctx.arc(size * 0.68, size * 0.36, size * 0.19, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = c4; ctx.lineWidth = size * 0.018;
      ctx.strokeRect(size * 0.1, size * 0.1, size * 0.8, size * 0.8);
    } else if (albumId === 'lp5') {
      // Precision architectural warp crosshairs & blocks
      ctx.fillStyle = c0; ctx.globalAlpha = 0.72;
      ctx.fillRect(size * 0.08, size * 0.08, size * 0.84, size * 0.84);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = c1; ctx.lineWidth = size * 0.012;
      for (let i = 1; i < 6; i++) {
        ctx.beginPath(); ctx.moveTo(size * (i / 6), size * 0.08); ctx.lineTo(size * (i / 6), size * 0.92); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(size * 0.08, size * (i / 6)); ctx.lineTo(size * 0.92, size * (i / 6)); ctx.stroke();
      }
      ctx.fillStyle = c2; ctx.fillRect(size * 0.33, size * 0.33, size * 0.34, size * 0.34);
      ctx.fillStyle = c0; ctx.beginPath(); ctx.moveTo(size * 0.5, size * 0.24); ctx.lineTo(size * 0.72, size * 0.7); ctx.lineTo(size * 0.28, size * 0.7); ctx.closePath(); ctx.fill();
      ctx.fillStyle = c3; ctx.beginPath(); ctx.arc(size * 0.5, size * 0.54, size * 0.075, 0, Math.PI * 2); ctx.fill();
    } else if (albumId === 'modal') {
      // Painterly interlocking moon & waves
      ctx.fillStyle = c4; ctx.globalAlpha = 0.85;
      ctx.beginPath(); ctx.arc(size * 0.36, size * 0.44, size * 0.25, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = c2;
      ctx.beginPath(); ctx.arc(size * 0.64, size * 0.48, size * 0.24, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = c1; ctx.globalCompositeOperation = 'screen';
      ctx.beginPath(); ctx.arc(size * 0.5, size * 0.34, size * 0.16, 0, Math.PI * 2); ctx.fill();
      ctx.globalCompositeOperation = 'source-over';
      ctx.strokeStyle = c3; ctx.lineWidth = size * 0.016;
      ctx.beginPath();
      for (let x = size * 0.12; x <= size * 0.88; x += 4) {
        const y = size * 0.78 + Math.sin(x * 0.04) * size * 0.035;
        if (x === size * 0.12) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    } else if (albumId === 'saw85') {
      // Iconic stark monochrome geometric A-sigil
      ctx.fillStyle = c0; ctx.globalAlpha = 0.82; ctx.fillRect(0, 0, size, size);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = c1; ctx.lineWidth = size * 0.075;
      ctx.beginPath(); ctx.arc(size * 0.5, size * 0.5, size * 0.34, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = c1; ctx.lineWidth = size * 0.068; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(size * 0.34, size * 0.72); ctx.lineTo(size * 0.52, size * 0.27); ctx.lineTo(size * 0.68, size * 0.72); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(size * 0.4, size * 0.56); ctx.lineTo(size * 0.62, size * 0.56); ctx.stroke();
    } else if (albumId === 'untrue') {
      // Rainy charcoal monochrome portrait silhouette + sodium glare
      ctx.fillStyle = c0; ctx.globalAlpha = 0.58; ctx.fillRect(0, 0, size, size);
      ctx.globalAlpha = 0.8;
      ctx.fillStyle = c2;
      ctx.beginPath(); ctx.ellipse(size * 0.5, size * 0.44, size * 0.2, size * 0.26, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = c0;
      ctx.beginPath(); ctx.ellipse(size * 0.46, size * 0.48, size * 0.18, size * 0.24, -0.1, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = c3; ctx.globalAlpha = 0.32; ctx.lineWidth = 1.5;
      for (let i = 0; i < 42; i++) {
        const rx = hash2(i, 1, seed) * size;
        const ry = hash2(i, 2, seed) * size;
        ctx.beginPath(); ctx.moveTo(rx, ry); ctx.lineTo(rx - 3, ry + size * 0.14); ctx.stroke();
      }
    } else if (albumId === 'tender') {
      // Swiss modernist bullseye quadrant print
      ctx.fillStyle = c0; ctx.fillRect(0, 0, size, size);
      ctx.fillStyle = c1; ctx.fillRect(size * 0.08, size * 0.08, size * 0.42, size * 0.84);
      ctx.fillStyle = c2; ctx.fillRect(size * 0.5, size * 0.08, size * 0.42, size * 0.46);
      ctx.fillStyle = c3; ctx.fillRect(size * 0.5, size * 0.54, size * 0.42, size * 0.38);
      ctx.fillStyle = c0; ctx.beginPath(); ctx.arc(size * 0.5, size * 0.5, size * 0.22, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = c1; ctx.beginPath(); ctx.arc(size * 0.5, size * 0.5, size * 0.11, 0, Math.PI * 2); ctx.fill();
    } else {
      // Rich geometric/organic op-art emblem for remaining records
      ctx.translate(size / 2, size / 2);
      for (let i = 5; i >= 1; i--) {
        ctx.strokeStyle = alb.colors[i % alb.colors.length];
        ctx.lineWidth = size * 0.028;
        ctx.globalAlpha = 0.86;
        if (seed % 2 === 0) {
          ctx.beginPath(); ctx.arc(0, 0, size * 0.075 * i, 0, Math.PI * 2); ctx.stroke();
        } else {
          ctx.save(); ctx.rotate(i * 0.18);
          const w = size * 0.14 * i;
          ctx.strokeRect(-w / 2, -w / 2, w, w);
          ctx.restore();
        }
      }
      ctx.globalAlpha = 1;
      ctx.fillStyle = c3;
      ctx.beginPath(); ctx.arc(0, 0, size * 0.06, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();

    // Subtle matte sleeve edge + micro catalog stamp
    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, size - 2, size - 2);

    const url = c.toDataURL('image/png');
    coverCache.set(key, url);
    return url;
  }

  window.SYNAPSE_ART = {
    ALBUMS,
    TRACKLIST_VDC,
    paintBayerBg,
    coverDataUrl,
  };
})();
