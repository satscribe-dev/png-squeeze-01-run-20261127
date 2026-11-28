// main.ts — re-encode PNG losslessly, sekecil mungkin (Node stdlib only).
// Port of squeeze.py (v1). Entry point kompetisi: node /bot/main.ts (Node 22,
// TypeScript erasable syntax only).
// Input: /input/<id>/image.png (atau MAKEFUN_INPUT_DIR), output:
// /output/<id>/image.png. Satu set = 8 instance, satu wall 60 detik.
// - decode PNG (colour type 0/2/3/4/6, bit depth 8, non-interlaced), unfilter
// - normalisasi ke RGBA, coba mode warna: palet (<=256 warna), grayscale
//   (R=G=B), RGB/RGBA; tiap baris pakai filter termurah (None/Sub/Up/Avg/Paeth,
//   biaya = jumlah |byte bertanda|); zlib level 9; ambil hasil terkecil
// - verifikasi: decode hasil, bandingkan piksel-demi-piksel dengan input;
//   kalau gagal, tulis ulang byte input apa adanya (format tetap sah)
// Deterministik: tanpa jam, tanpa random; dua eksekusi menulis byte yang sama.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';

const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}

function unfilter(data: Buffer, w: number, h: number, bpp: number): Buffer {
  const rowLen = w * bpp;
  const out = Buffer.alloc(h * rowLen);
  let prev = Buffer.alloc(rowLen);
  let pos = 0;
  for (let y = 0; y < h; y++) {
    const f = data[pos];
    pos += 1;
    const row = Buffer.from(data.subarray(pos, pos + rowLen));
    pos += rowLen;
    if (f === 1) {
      for (let i = bpp; i < rowLen; i++) row[i] = (row[i] + row[i - bpp]) & 255;
    } else if (f === 2) {
      for (let i = 0; i < rowLen; i++) row[i] = (row[i] + prev[i]) & 255;
    } else if (f === 3) {
      for (let i = 0; i < rowLen; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        row[i] = (row[i] + ((a + prev[i]) >> 1)) & 255;
      }
    } else if (f === 4) {
      for (let i = 0; i < rowLen; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        const b = prev[i];
        const cc = i >= bpp ? prev[i - bpp] : 0;
        const p = a + b - cc;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - cc);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : cc;
        row[i] = (row[i] + pr) & 255;
      }
    } else if (f !== 0) {
      throw new Error('filter tidak dikenal: ' + f);
    }
    row.copy(out, y * rowLen);
    prev = row;
  }
  return out;
}

interface Decoded {
  w: number;
  h: number;
  rgba: Buffer;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(data: Buffer): Decoded {
  if (data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('bukan PNG');
  let pos = 8;
  let w = 0;
  let h = 0;
  let ct = 6;
  const idat: Buffer[] = [];
  let plte: Buffer | null = null;
  let trns: Buffer | null = null;
  while (pos < data.length) {
    const len = data.readUInt32BE(pos);
    const type = data.toString('ascii', pos + 4, pos + 8);
    const part = data.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      w = part.readUInt32BE(0);
      h = part.readUInt32BE(4);
      const bd = part[8];
      ct = part[9];
      const inter = part[12];
      if (bd !== 8 || inter !== 0) throw new Error('bit depth/interlace tidak didukung');
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(part));
    } else if (type === 'PLTE') {
      plte = Buffer.from(part);
    } else if (type === 'tRNS') {
      trns = Buffer.from(part);
    }
  }
  const ch = CHANNELS[ct] ?? 4;
  const raw = inflateSync(Buffer.concat(idat));
  const px = unfilter(raw, w, h, ch);
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const p = i * ch;
    const o = i * 4;
    if (ct === 0) {
      rgba[o] = px[p];
      rgba[o + 1] = px[p];
      rgba[o + 2] = px[p];
      rgba[o + 3] = 255;
    } else if (ct === 2) {
      rgba[o] = px[p];
      rgba[o + 1] = px[p + 1];
      rgba[o + 2] = px[p + 2];
      rgba[o + 3] = 255;
    } else if (ct === 3) {
      const idx = px[p];
      const pal = plte as Buffer;
      rgba[o] = pal[idx * 3];
      rgba[o + 1] = pal[idx * 3 + 1];
      rgba[o + 2] = pal[idx * 3 + 2];
      rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
    } else if (ct === 4) {
      rgba[o] = px[p];
      rgba[o + 1] = px[p];
      rgba[o + 2] = px[p];
      rgba[o + 3] = px[p + 1];
    } else {
      rgba[o] = px[p];
      rgba[o + 1] = px[p + 1];
      rgba[o + 2] = px[p + 2];
      rgba[o + 3] = px[p + 3];
    }
  }
  return { w, h, rgba };
}

function filterRow(row: Buffer, prev: Buffer, bpp: number, f: number): Buffer {
  const out = Buffer.from(row);
  if (f === 0) return out;
  if (f === 1) {
    for (let i = out.length - 1; i >= bpp; i--) out[i] = (out[i] - row[i - bpp]) & 255;
  } else if (f === 2) {
    for (let i = 0; i < out.length; i++) out[i] = (out[i] - prev[i]) & 255;
  } else if (f === 3) {
    for (let i = 0; i < out.length; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      out[i] = (out[i] - ((a + prev[i]) >> 1)) & 255;
    }
  } else if (f === 4) {
    for (let i = 0; i < out.length; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const cc = i >= bpp ? prev[i - bpp] : 0;
      const p = a + b - cc;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - cc);
      const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : cc;
      out[i] = (out[i] - pr) & 255;
    }
  }
  return out;
}

function rowCost(buf: Buffer): number {
  let s = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    s += b < 128 ? b : 256 - b;
  }
  return s;
}

function encodePng(w: number, h: number, rgba: Buffer, mode: string): Buffer {
  let ct = 6;
  let ch = 4;
  let plte: Buffer | null = null;
  let trns: Buffer | null = null;
  const rows: Buffer[] = [];
  if (mode === 'palette') {
    const colors: number[] = [];
    const idx = new Map<number, number>();
    for (let i = 0; i < rgba.length; i += 4) {
      const key = rgba.readUInt32BE(i);
      if (!idx.has(key)) {
        idx.set(key, colors.length);
        colors.push(key);
      }
    }
    const pal = Buffer.alloc(colors.length * 3);
    const tr = Buffer.alloc(colors.length);
    colors.forEach((c, i) => {
      pal[i * 3] = (c >>> 24) & 255;
      pal[i * 3 + 1] = (c >>> 16) & 255;
      pal[i * 3 + 2] = (c >>> 8) & 255;
      tr[i] = c & 255;
    });
    for (let y = 0; y < h; y++) {
      const row = Buffer.alloc(w);
      for (let x = 0; x < w; x++) {
        const got = idx.get(rgba.readUInt32BE((y * w + x) * 4));
        row[x] = got === undefined ? 0 : got;
      }
      rows.push(row);
    }
    ct = 3;
    ch = 1;
    plte = pal;
    trns = tr.every((a) => a === 255) ? null : tr;
  } else if (mode === 'gray') {
    for (let y = 0; y < h; y++) {
      const row = Buffer.alloc(w);
      for (let x = 0; x < w; x++) row[x] = rgba[(y * w + x) * 4];
      rows.push(row);
    }
    ct = 0;
    ch = 1;
  } else if (mode === 'gray_alpha') {
    for (let y = 0; y < h; y++) {
      const row = Buffer.alloc(w * 2);
      for (let x = 0; x < w; x++) {
        row[x * 2] = rgba[(y * w + x) * 4];
        row[x * 2 + 1] = rgba[(y * w + x) * 4 + 3];
      }
      rows.push(row);
    }
    ct = 4;
    ch = 2;
  } else if (mode === 'rgb') {
    for (let y = 0; y < h; y++) {
      const row = Buffer.alloc(w * 3);
      for (let x = 0; x < w; x++) {
        row[x * 3] = rgba[(y * w + x) * 4];
        row[x * 3 + 1] = rgba[(y * w + x) * 4 + 1];
        row[x * 3 + 2] = rgba[(y * w + x) * 4 + 2];
      }
      rows.push(row);
    }
    ct = 2;
    ch = 3;
  } else {
    for (let y = 0; y < h; y++) rows.push(Buffer.from(rgba.subarray(y * w * 4, (y + 1) * w * 4)));
    ct = 6;
    ch = 4;
  }
  const candidates: Buffer[] = [];
  // (a) tiap baris pakai filter termurah menurut biaya |byte bertanda|
  {
    const body: Buffer[] = [];
    let prev = Buffer.alloc(w * ch);
    for (const row of rows) {
      let bestF = 0;
      let bestEnc: Buffer = row;
      let bestCost = Infinity;
      for (let f = 0; f < 5; f++) {
        const enc = filterRow(row, prev, ch, f);
        const c = rowCost(enc);
        if (c < bestCost) {
          bestCost = c;
          bestF = f;
          bestEnc = enc;
        }
      }
      body.push(Buffer.from([bestF]), bestEnc);
      prev = row;
    }
    candidates.push(Buffer.concat(body));
  }
  // (b) satu filter untuk seluruh gambar (5 pilihan), seperti squeeze.py v1
  for (let f = 0; f < 5; f++) {
    const body: Buffer[] = [];
    let prev = Buffer.alloc(w * ch);
    for (const row of rows) {
      body.push(Buffer.from([f]), filterRow(row, prev, ch, f));
      prev = row;
    }
    candidates.push(Buffer.concat(body));
  }
  // (c) satu filter per grup 32 baris, dipilih by deflate level 6 grup itu
  {
    const body: Buffer[] = [];
    const GROUP = 32;
    for (let g = 0; g < rows.length; g += GROUP) {
      const group = rows.slice(g, g + GROUP);
      const prev0 = g === 0 ? Buffer.alloc(w * ch) : rows[g - 1];
      let bestParts: Buffer[] = [];
      let bestSize = Infinity;
      for (let f = 0; f < 5; f++) {
        const parts: Buffer[] = [];
        let prev = prev0;
        for (const row of group) {
          parts.push(Buffer.from([f]), filterRow(row, prev, ch, f));
          prev = row;
        }
        const c = deflateSync(Buffer.concat(parts), { level: 6 });
        if (c.length < bestSize) {
          bestSize = c.length;
          bestParts = parts;
        }
      }
      body.push(...bestParts);
    }
    candidates.push(Buffer.concat(body));
  }
  // pilih kandidat dengan hasil deflate level 6 terkecil, lalu kompres ulang
  // pemenangnya di level 9 (ranking level 6 ~ level 9, jauh lebih cepat)
  let bestBody: Buffer | null = null;
  let bestSize = Infinity;
  for (const cand of candidates) {
    const c = deflateSync(cand, { level: 6 });
    if (c.length < bestSize) {
      bestSize = c.length;
      bestBody = cand;
    }
  }
  const comp = bestFinal(bestBody as Buffer);
  const parts: Buffer[] = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = ct;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  parts.push(chunk('IHDR', ihdr));
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', comp));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// kompres final: coba varian level 9 (default / memLevel 9 / Z_FILTERED /
// keduanya), ambil yang terkecil — varian cuma 4x deflate per mode.
function bestFinal(body: Buffer): Buffer {
  const variants = [
    { level: 9 },
    { level: 9, memLevel: 9 },
    { level: 9, strategy: zlibConstants.Z_FILTERED },
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED },
  ];
  let best: Buffer | null = null;
  for (const v of variants) {
    const c = deflateSync(body, v);
    if (best === null || c.length < best.length) best = c;
  }
  return best as Buffer;
}

function squeezeOne(input: Buffer): Buffer {
  const { w, h, rgba } = decodePng(input);
  const colors = new Set<number>();
  let allGray = true;
  let allOpaque = true;
  for (let i = 0; i < rgba.length; i += 4) {
    colors.add(rgba.readUInt32BE(i));
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (r !== g || g !== b) allGray = false;
    if (a !== 255) allOpaque = false;
  }
  const modes = ['rgba'];
  if (colors.size <= 256) modes.push('palette');
  if (allGray) modes.push(allOpaque ? 'gray' : 'gray_alpha');
  if (allOpaque) modes.push('rgb');
  let best: Buffer | null = null;
  for (const m of modes) {
    const out = encodePng(w, h, rgba, m);
    if (best === null || out.length < best.length) best = out;
  }
  const finalOut = best as Buffer;
  const back = decodePng(finalOut);
  if (back.w !== w || back.h !== h || !back.rgba.equals(rgba)) {
    throw new Error('verifikasi gagal: piksel hasil tidak sama dengan input');
  }
  return finalOut;
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const inPath = join(I, id, 'image.png');
  const outDir = join(O, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  try {
    const input = readFileSync(inPath);
    writeFileSync(outPath, squeezeOne(input));
  } catch {
    copyFileSync(inPath, outPath);
  }
}
