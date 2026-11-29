import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants as Z, deflateSync, inflateSync } from 'node:zlib';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf: Buffer, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.allocUnsafe(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function png(width: number, height: number, colourType: number, raw: Buffer, extra: Buffer[]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  const idat = deflateSync(raw, { level: 9, memLevel: 9, strategy: Z.Z_DEFAULT_STRATEGY });
  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), ...extra, chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function predictor(type: number, cur: Buffer, prev: Buffer | null, i: number, bpp: number): number {
  const a = i >= bpp ? cur[i - bpp] : 0;
  const b = prev ? prev[i] : 0;
  if (type === 0) return 0;
  if (type === 1) return a;
  if (type === 2) return b;
  if (type === 3) return (a + b) >> 1;
  return paeth(a, b, prev && i >= bpp ? prev[i - bpp] : 0);
}

function filterImage(samples: Buffer, width: number, height: number, bpp: number, mode: number | 'minsum'): Buffer {
  const stride = width * bpp;
  const raw = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const offset = y * stride;
    const prev = y ? samples.subarray(offset - stride, offset) : null;
    const cur = samples.subarray(offset, offset + stride);
    let chosen = mode as number;
    if (mode === 'minsum') {
      let best = Number.POSITIVE_INFINITY;
      for (let t = 0; t < 5; t++) {
        let cost = 0;
        for (let i = 0; i < stride; i++) {
          const value = (cur[i] - predictor(t, cur, prev, i, bpp)) & 255;
          cost += value < 128 ? value : 256 - value;
        }
        if (cost < best) { best = cost; chosen = t; }
      }
    }
    const out = y * (stride + 1);
    raw[out] = chosen;
    for (let i = 0; i < stride; i++) raw[out + 1 + i] = (cur[i] - predictor(chosen, cur, prev, i, bpp)) & 255;
  }
  return raw;
}

function filteredVariants(samples: Buffer, width: number, height: number, bpp: number): Buffer[] {
  const variants = [filterImage(samples, width, height, bpp, 'minsum')];
  for (let type = 0; type < 5; type++) {
    const candidate = filterImage(samples, width, height, bpp, type);
    if (!variants.some((existing) => existing.equals(candidate))) variants.push(candidate);
  }
  return variants;
}

function decodeStoredRgba(file: Buffer): { width: number; height: number; rgba: Buffer } {
  if (!file.subarray(0, 8).equals(PNG_SIG)) throw new Error('bad PNG signature');
  let at = 8, width = 0, height = 0;
  const idats: Buffer[] = [];
  while (at + 12 <= file.length) {
    const len = file.readUInt32BE(at);
    const type = file.toString('ascii', at + 4, at + 8);
    const data = file.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); }
    else if (type === 'IDAT') idats.push(data);
    at += 12 + len;
    if (type === 'IEND') break;
  }
  const stride = width * 4;
  const raw = inflateSync(idats.length === 1 ? idats[0] : Buffer.concat(idats));
  if (width !== 1280 || height !== 720 || raw.length !== height * (stride + 1)) throw new Error('unexpected input dimensions or data');
  const rgba = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y++) {
    const src = y * (stride + 1);
    if (raw[src] !== 0) throw new Error('input row is not unfiltered');
    raw.copy(rgba, y * stride, src + 1, src + 1 + stride);
  }
  return { width, height, rgba };
}

function transparencyKey(rgba: Buffer): { hasTransparent: boolean; hasPartial: boolean; rgb: number | null; gray: number | null; opaque: boolean; grayscale: boolean } {
  let opaque = true, grayscale = true, hasTransparent = false, hasPartial = false;
  let transparentRgb: number | null = null, transparentGray: number | null = null;
  let rgbUnique = true, grayUnique = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (r !== g || g !== b) grayscale = false;
    if (a !== 255) opaque = false;
    if (a > 0 && a < 255) hasPartial = true;
    if (a === 0) {
      hasTransparent = true;
      const rgb = (r << 16) | (g << 8) | b;
      if (transparentRgb === null) transparentRgb = rgb;
      else if (transparentRgb !== rgb) rgbUnique = false;
      if (transparentGray === null) transparentGray = r;
      else if (transparentGray !== r) grayUnique = false;
    }
  }
  if (rgbUnique && transparentRgb !== null) {
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i + 3] > 0 && ((rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]) === transparentRgb) {
        rgbUnique = false;
        break;
      }
    }
  }
  if (grayUnique && transparentGray !== null) {
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i + 3] > 0 && rgba[i] === transparentGray) {
        grayUnique = false;
        break;
      }
    }
  }
  return { hasTransparent, hasPartial, rgb: rgbUnique ? transparentRgb : null, gray: grayUnique ? transparentGray : null, opaque, grayscale };
}

function paletteOf(rgba: Buffer): { colours: number[]; indices: Buffer } | null {
  const map = new Map<number, number>();
  for (let i = 0; i < rgba.length; i += 4) {
    const key = ((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]) >>> 0;
    if (!map.has(key)) {
      if (map.size === 256) return null;
      map.set(key, map.size);
    }
  }
  const colours = [...map.keys()];
  const indices = Buffer.allocUnsafe(rgba.length / 4);
  for (let p = 0, i = 0; p < indices.length; p++, i += 4) {
    const key = ((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]) >>> 0;
    indices[p] = map.get(key)!;
  }
  return { colours, indices };
}

function paletteChunks(colours: number[]): Buffer[] {
  const plte = Buffer.allocUnsafe(colours.length * 3);
  const alpha = Buffer.allocUnsafe(colours.length);
  let hasAlpha = false;
  for (let i = 0; i < colours.length; i++) {
    const c = colours[i];
    plte[i * 3] = c >>> 24;
    plte[i * 3 + 1] = (c >>> 16) & 255;
    plte[i * 3 + 2] = (c >>> 8) & 255;
    alpha[i] = c & 255;
    if (alpha[i] !== 255) hasAlpha = true;
  }
  const chunks = [chunk('PLTE', plte)];
  if (hasAlpha) {
    let n = alpha.length;
    while (n && alpha[n - 1] === 255) n--;
    chunks.push(chunk('tRNS', alpha.subarray(0, n)));
  }
  return chunks;
}

function greyKey(value: number): Buffer { return Buffer.from([0, value]); }
function rgbKey(value: number): Buffer { return Buffer.from([0, (value >>> 16) & 255, 0, (value >>> 8) & 255, 0, value & 255]); }

function bestPng(width: number, height: number, rgba: Buffer): Buffer {
  const info = transparencyKey(rgba);
  const candidates: { type: number; bpp: number; samples: Buffer; extra: Buffer[] }[] = [];
  const n = width * height;
  if (info.grayscale) {
    const grayAlpha = Buffer.allocUnsafe(n * 2);
    const gray = Buffer.allocUnsafe(n);
    for (let p = 0, s = 0, d = 0; p < n; p++, s += 4, d += 2) {
      gray[p] = rgba[s];
      grayAlpha[d] = rgba[s];
      grayAlpha[d + 1] = rgba[s + 3];
    }
    if (!info.hasPartial && (!info.hasTransparent || info.gray !== null)) {
      candidates.push({ type: 0, bpp: 1, samples: gray, extra: info.hasTransparent ? [chunk('tRNS', greyKey(info.gray!))] : [] });
    }
    if (!info.opaque) candidates.push({ type: 4, bpp: 2, samples: grayAlpha, extra: [] });
  } else if (info.opaque || (!info.hasPartial && info.hasTransparent && info.rgb !== null)) {
    const rgb = Buffer.allocUnsafe(n * 3);
    for (let p = 0, s = 0, d = 0; p < n; p++, s += 4, d += 3) {
      rgb[d] = rgba[s]; rgb[d + 1] = rgba[s + 1]; rgb[d + 2] = rgba[s + 2];
    }
    candidates.push({ type: 2, bpp: 3, samples: rgb, extra: info.hasTransparent ? [chunk('tRNS', rgbKey(info.rgb!))] : [] });
  }
  if (!info.opaque) candidates.push({ type: 6, bpp: 4, samples: rgba, extra: [] });
  const palette = paletteOf(rgba);
  if (palette) candidates.push({ type: 3, bpp: 1, samples: palette.indices, extra: paletteChunks(palette.colours) });
  if (!candidates.length) throw new Error('no exact PNG representation');

  let best: Buffer | null = null;
  const strategies = [Z.Z_DEFAULT_STRATEGY, Z.Z_FILTERED, Z.Z_RLE, Z.Z_FIXED];
  for (const candidate of candidates) {
    for (const raw of filteredVariants(candidate.samples, width, height, candidate.bpp)) {
      for (const strategy of strategies) {
        const ihdr = Buffer.alloc(13);
        ihdr.writeUInt32BE(width, 0);
        ihdr.writeUInt32BE(height, 4);
        ihdr[8] = 8;
        ihdr[9] = candidate.type;
        const compressed = deflateSync(raw, { level: 9, memLevel: 9, strategy });
        const file = Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), ...candidate.extra, chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0))]);
        if (best === null || file.length < best.length) best = file;
      }
    }
  }
  return best!;
}

for (const id of readdirSync(INPUT).sort()) {
  const { width, height, rgba } = decodeStoredRgba(readFileSync(join(INPUT, id, 'image.png')));
  const result = bestPng(width, height, rgba);
  if (result.length > 4 * 1024 * 1024) throw new Error(`${id} output exceeds the per-image limit`);
  const dir = join(OUTPUT, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'image.png'), result);
}
