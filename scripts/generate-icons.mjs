// Generates Cognitive Maximalism SYNAPSE desktop icons (32x32, 128x128, 256x256 PNG + Windows ICO)
// Uses pure Node.js zlib PNG encoding — zero external image dependencies!
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const outDir = path.resolve('src-tauri/icons');
fs.mkdirSync(outDir, { recursive: true });

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, makeChunk('IHDR', ihdr), makeChunk('IDAT', idat), makeChunk('IEND', Buffer.alloc(0))]);
}

// 4x4 Bayer matrix for Nous pixelated/dithered aesthetic
const BAYER4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

// 8x8 crisp pixel "S" + synaptic glyph bitmap
function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const setPx = (x, y, r, g, b, a = 255) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const idx = (y * size + x) * 4;
    rgba[idx] = r;
    rgba[idx + 1] = g;
    rgba[idx + 2] = b;
    rgba[idx + 3] = a;
  };

  const block = Math.max(1, Math.floor(size / 32));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const gx = Math.floor(x / block);
      const gy = Math.floor(y / block);
      const nx = x / size - 0.5;
      const ny = y / size - 0.5;
      const dist = Math.hypot(nx, ny);

      // Base Obsidian Moss (#0D0F0C) with subtle Bayer cobalt/ochre field
      let r = 13, g = 15, b = 12;
      const bayer = (BAYER4[gy & 3][gx & 3] + 0.5) / 16.0;
      const ring = Math.exp(-Math.pow((dist - 0.34) * 9.0, 2.0));
      if (ring > bayer * 0.85) {
        // Electric Cobalt (#0053FD)
        r = 0; g = 83; b = 253;
      }

      // Outer 1px crisp Acid Lime frame (#C8FF00)
      const border = Math.max(1, Math.floor(size / 32));
      const inFrame = x < border || y < border || x >= size - border || y >= size - border;
      if (inFrame) {
        r = 200; g = 255; b = 0;
      }

      // Corner registration marks (#EAE4D3)
      const mark = Math.max(2, Math.floor(size * 0.12));
      const t = Math.max(1, Math.floor(size / 24));
      const nearCorner =
        (x >= border * 2 && x < border * 2 + mark && y >= border * 2 && y < border * 2 + t) ||
        (x >= border * 2 && x < border * 2 + t && y >= border * 2 && y < border * 2 + mark) ||
        (x >= size - border * 2 - mark && x < size - border * 2 && y >= size - border * 2 - t && y < size - border * 2) ||
        (x >= size - border * 2 - t && x < size - border * 2 && y >= size - border * 2 - mark && y < size - border * 2);
      if (nearCorner) {
        r = 234; g = 228; b = 211;
      }

      // Bold architectural pixelated "S" / Synaptic wave glyph in center
      const u = (x / size - 0.5) * 2.0;
      const v = (y / size - 0.5) * 2.0;
      const qx = Math.floor((u + 1) * 8); // 0..15
      const qy = Math.floor((v + 1) * 8); // 0..15
      const sGlyph =
        (qy >= 3 && qy <= 4 && qx >= 4 && qx <= 12) ||
        (qy >= 5 && qy <= 6 && qx >= 4 && qx <= 6) ||
        (qy >= 7 && qy <= 8 && qx >= 4 && qx <= 12) ||
        (qy >= 9 && qy <= 10 && qx >= 10 && qx <= 12) ||
        (qy >= 11 && qy <= 12 && qx >= 4 && qx <= 12);
      if (sGlyph) {
        // Acid Lime core + Parchment highlight
        if (qy <= 4 || qy >= 11) {
          r = 200; g = 255; b = 0;
        } else {
          r = 234; g = 228; b = 211;
        }
      }
      // Chromatic misregistration echo (+1 block ochre/vermilion)
      const qxShift = Math.floor((u + 1) * 8) - 1;
      const sEcho =
        !sGlyph &&
        ((qy >= 7 && qy <= 8 && qxShift >= 4 && qxShift <= 12) ||
          (qy >= 11 && qy <= 12 && qxShift >= 4 && qxShift <= 12));
      if (sEcho) {
        r = 255; g = 59; b = 31;
      }

      setPx(x, y, r, g, b, 255);
    }
  }
  return encodePng(size, size, rgba);
}

const png32 = renderIcon(32);
const png128 = renderIcon(128);
const png256 = renderIcon(256);

fs.writeFileSync(path.join(outDir, '32x32.png'), png32);
fs.writeFileSync(path.join(outDir, '128x128.png'), png128);
fs.writeFileSync(path.join(outDir, '128x128@2x.png'), png256);

// Build ICO embedding PNG256 + PNG32
function encodeIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // icon type
  header.writeUInt16LE(entries.length, 4);

  let offset = 6 + entries.length * 16;
  const dirEntries = [];
  for (const e of entries) {
    const d = Buffer.alloc(16);
    d[0] = e.size >= 256 ? 0 : e.size;
    d[1] = e.size >= 256 ? 0 : e.size;
    d[2] = 0;
    d[3] = 0;
    d.writeUInt16LE(1, 4);
    d.writeUInt16LE(32, 6);
    d.writeUInt32LE(e.png.length, 8);
    d.writeUInt32LE(offset, 12);
    offset += e.png.length;
    dirEntries.push(d);
  }
  return Buffer.concat([header, ...dirEntries, ...entries.map((e) => e.png)]);
}

const ico = encodeIco([
  { size: 32, png: png32 },
  { size: 256, png: png256 },
]);
fs.writeFileSync(path.join(outDir, 'icon.ico'), ico);
console.log('Generated SYNAPSE icons in src-tauri/icons/');
