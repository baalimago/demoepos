// Crops a painted picture to its panel's shape and makes smaller copies of it, so a phone is
// not sent a desktop-sized file. Pure JavaScript (vendored jpeg-js): the deploy has no native
// image library. Reads JPEG and PNG (image models without a format choice answer in PNG);
// anything else is served as it came.
import decode from './vendor/jpeg-decoder.cjs';
import encode from './vendor/jpeg-encoder.cjs';

// zlib is only needed for PNG; without it PNG pictures are served as they came.
let inflate = null;
try { ({ inflateSync: inflate } = await import('node:zlib')); } catch {}

// A PNG as { width, height, data: RGBA bytes }, or null. 8 or 16 bits a channel, grey, RGB or
// palette, with or without alpha; interlaced files are not read. Transparency is flattened
// onto white by the JPEG encoder ignoring alpha, which is fine for painted panels.
export function decodePng(bytes) {
  if (!inflate || bytes.length < 33 || bytes.readUInt32BE(0) !== 0x89504e47 || bytes.readUInt32BE(4) !== 0x0d0a1a0a) return null;
  let width = 0, height = 0, depth = 0, type = 0, palette = null;
  const parts = [];
  for (let at = 8; at + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(at), name = bytes.toString('latin1', at + 4, at + 8), body = bytes.subarray(at + 8, at + 8 + size);
    if (name === 'IHDR') {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]; type = body[9];
      if (body[12] !== 0 || (depth !== 8 && depth !== 16) || ![0, 2, 3, 4, 6].includes(type) || (type === 3 && depth !== 8)) return null;
      if (!width || !height || width * height > 30_000_000) return null;
    } else if (name === 'PLTE') palette = body;
    else if (name === 'IDAT') parts.push(body);
    else if (name === 'IEND') break;
    at += 12 + size;
  }
  if (!width || !parts.length || (type === 3 && !palette)) return null;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type], step = depth / 8, bpp = channels * step, stride = width * bpp;
  let raw;
  try { raw = inflate(Buffer.concat(parts)); } catch { return null; }
  if (raw.length < (stride + 1) * height) return null;
  const data = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride), line = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const start = y * (stride + 1), filter = raw[start];
    for (let x = 0; x < stride; x += 1) {
      const value = raw[start + 1 + x], a = x >= bpp ? line[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      line[x] = (value + add) & 255;
    }
    for (let x = 0, o = y * width * 4; x < width; x += 1, o += 4) {
      const i = x * bpp;
      if (type === 3) { const k = line[i] * 3; data[o] = palette[k]; data[o + 1] = palette[k + 1]; data[o + 2] = palette[k + 2]; }
      else if (type === 0 || type === 4) { data[o] = data[o + 1] = data[o + 2] = line[i]; }
      else { data[o] = line[i]; data[o + 1] = line[i + step]; data[o + 2] = line[i + 2 * step]; }
      data[o + 3] = 255;
    }
    [prev, line] = [line, prev];
  }
  return { width, height, data };
}

// Pixels of a JPEG or a PNG, or null for anything else.
function pixelsOf(bytes) {
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return decode(bytes, { useTArray: true, maxMemoryUsageInMB: 384, maxResolutionInMP: 30 });
    if (bytes[0] === 0x89 && bytes[1] === 0x50) return decodePng(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
  } catch {}
  return null;
}

// Widths we serve. A panel is at most about 950 CSS pixels wide (the wide one) or 470 (the
// tall ones), so 1600 covers a 2x screen on the widest and 480 a phone at 1x.
export const WIDTHS = [480, 800, 1200, 1600];

// Area-average downscale of an RGBA crop: every source pixel lands in exactly one target pixel.
function resample(src, srcW, cropX, cropY, cropW, cropH, outW, outH) {
  const out = new Uint8Array(outW * outH * 4);
  const sums = new Float64Array(outW * 3);
  const counts = new Uint32Array(outW);
  const xMap = new Uint32Array(cropW);
  for (let x = 0; x < cropW; x += 1) xMap[x] = Math.min(outW - 1, Math.floor((x * outW) / cropW));
  let row = 0;
  for (let oy = 0; oy < outH; oy += 1) {
    const end = oy === outH - 1 ? cropH : Math.floor(((oy + 1) * cropH) / outH);
    sums.fill(0); counts.fill(0);
    for (; row < end; row += 1) {
      let i = ((cropY + row) * srcW + cropX) * 4;
      for (let x = 0; x < cropW; x += 1, i += 4) {
        const o = xMap[x] * 3;
        sums[o] += src[i]; sums[o + 1] += src[i + 1]; sums[o + 2] += src[i + 2];
        counts[xMap[x]] += 1;
      }
    }
    for (let ox = 0; ox < outW; ox += 1) {
      const n = counts[ox] || 1, o = (oy * outW + ox) * 4;
      out[o] = sums[ox * 3] / n; out[o + 1] = sums[ox * 3 + 1] / n; out[o + 2] = sums[ox * 3 + 2] / n; out[o + 3] = 255;
    }
  }
  return out;
}

// One copy at an exact size (centre-cropped), for link previews. Null when it is not a JPEG or PNG.
export function makeCopy(bytes, w, h, quality = 85) {
  const image = pixelsOf(bytes);
  if (!image) return null;
  const { width, height, data } = image;
  let cropW = width, cropH = Math.round(width * h / w);
  if (cropH > height) { cropH = height; cropW = Math.round(height * w / h); }
  const outW = Math.min(w, cropW), outH = Math.round(outW * h / w);
  const pixels = resample(data, width, Math.floor((width - cropW) / 2), Math.floor((height - cropH) / 2), cropW, cropH, outW, outH);
  return { bytes: encode({ data: pixels, width: outW, height: outH }, quality).data, w: outW, h: outH };
}

// aspect is width / height of the panel. Returns [{ bytes, w, h }] from small to large, or
// null when the picture is not a JPEG or PNG we can read (the caller then serves the original).
export function makeVariants(bytes, aspect, quality = 88) {
  const image = pixelsOf(bytes);
  if (!image) return null;
  const { width, height, data } = image;
  // Centre-crop to the panel's shape, so the browser never downloads pixels it would cut off.
  let cropW = width, cropH = Math.round(width / aspect);
  if (cropH > height) { cropH = height; cropW = Math.round(height * aspect); }
  const cropX = Math.floor((width - cropW) / 2), cropY = Math.floor((height - cropH) / 2);
  const widths = WIDTHS.filter(w => w < cropW * 0.9); // a copy nearly as big as the largest is not worth a file
  widths.push(Math.min(cropW, WIDTHS.at(-1))); // the largest copy: the crop itself, capped
  const variants = [];
  for (const w of [...new Set(widths)].sort((a, b) => a - b)) {
    const h = Math.round(w / aspect);
    const pixels = resample(data, width, cropX, cropY, cropW, cropH, w, h);
    variants.push({ bytes: encode({ data: pixels, width: w, height: h }, quality).data, w, h });
  }
  return variants;
}

// One painted sheet holding a grid of pictures (rows x cols), cut into its cells. The painter is
// asked for plain light gutters between the cells; the cut looks for them near each expected
// line (the brightest, flattest band of rows or columns) and falls back to the exact middle.
// Each cell is then trimmed of any light margin and centre-cropped to `aspect`. Returns
// [{ bytes: JPEG, w, h }] in reading order, or null when the sheet cannot be read.
export function cutGrid(bytes, { rows = 2, cols = 2, aspect = 16 / 9, quality = 92 } = {}) {
  const image = pixelsOf(bytes);
  if (!image) return null;
  const { width, height, data } = image;
  const light = (x, y) => { const i = (y * width + x) * 4; return (data[i] + data[i + 1] + data[i + 2]) / 3; };
  // Score of one line (a row when horizontal): mean brightness minus spread. Sampled every 2 px.
  const lineScore = (pos, horizontal, from, to) => {
    let sum = 0, sq = 0, n = 0;
    for (let t = from; t < to; t += 2) { const v = horizontal ? light(t, pos) : light(pos, t); sum += v; sq += v * v; n += 1; }
    const mean = sum / n, spread = Math.sqrt(Math.max(0, sq / n - mean * mean));
    return { mean, spread, score: mean - 2 * spread };
  };
  // A gutter line near `expect` (a fraction of the side). Returns [start, end) of the band, or a 0-wide cut.
  const gutter = (expect, horizontal, from, to) => {
    const side = horizontal ? height : width, centre = Math.round(expect * side), reach = Math.round(side * 0.12);
    const scores = [];
    for (let pos = Math.max(1, centre - reach); pos < Math.min(side - 1, centre + reach); pos += 1) scores.push({ pos, ...lineScore(pos, horizontal, from, to) });
    const clean = scores.filter(one => one.mean > 215 && one.spread < 22);
    if (!clean.length) return [centre, centre];
    // The longest run of clean lines, nearest the expected place on a tie.
    let best = null, run = null;
    for (const one of clean) {
      if (run && one.pos === run.end) run.end += 1; else run = { start: one.pos, end: one.pos + 1 };
      if (!best || run.end - run.start > best.end - best.start || (run.end - run.start === best.end - best.start && Math.abs((run.start + run.end) / 2 - centre) < Math.abs((best.start + best.end) / 2 - centre))) best = { ...run };
    }
    return [best.start, best.end];
  };
  const rowCuts = [0];
  for (let r = 1; r < rows; r += 1) rowCuts.push(...gutter(r / rows, true, 0, width));
  rowCuts.push(height);
  const cells = [];
  for (let r = 0; r < rows; r += 1) {
    const top = rowCuts[r * 2], bottom = rowCuts[r * 2 + 1];
    const colCuts = [0];
    for (let c = 1; c < cols; c += 1) colCuts.push(...gutter(c / cols, false, top, bottom));
    colCuts.push(width);
    for (let c = 0; c < cols; c += 1) {
      let x0 = colCuts[c * 2], x1 = colCuts[c * 2 + 1], y0 = top, y1 = bottom;
      // Trim light margins (a frame line or a gutter the search missed), at most 8% a side.
      const maxX = Math.round((x1 - x0) * 0.08), maxY = Math.round((y1 - y0) * 0.08);
      const isMargin = (pos, horizontal, a, b) => { const s = lineScore(pos, horizontal, a, b); return s.mean > 225 && s.spread < 18; };
      for (let k = 0; k < maxY && isMargin(y0, true, x0, x1); k += 1) y0 += 1;
      for (let k = 0; k < maxY && isMargin(y1 - 1, true, x0, x1); k += 1) y1 -= 1;
      for (let k = 0; k < maxX && isMargin(x0, false, y0, y1); k += 1) x0 += 1;
      for (let k = 0; k < maxX && isMargin(x1 - 1, false, y0, y1); k += 1) x1 -= 1;
      // Inset by 1% so no sliver of gutter or frame line is left at the edge.
      const ix = Math.round((x1 - x0) * 0.01), iy = Math.round((y1 - y0) * 0.01);
      x0 += ix; x1 -= ix; y0 += iy; y1 -= iy;
      let cropW = x1 - x0, cropH = Math.round(cropW / aspect);
      if (cropH > y1 - y0) { cropH = y1 - y0; cropW = Math.round(cropH * aspect); }
      const cropX = x0 + Math.floor((x1 - x0 - cropW) / 2), cropY = y0 + Math.floor((y1 - y0 - cropH) / 2);
      const pixels = resample(data, width, cropX, cropY, cropW, cropH, cropW, cropH);
      cells.push({ bytes: Buffer.from(encode({ data: pixels, width: cropW, height: cropH }, quality).data), w: cropW, h: cropH });
    }
  }
  return cells;
}

// A cut-out of one part of a picture (box = [x0, y0, x1, y1] as fractions), grown by `pad` of its
// size on every side and kept inside the picture, at most `max` px on its long side. Used for the
// portrait of a character off the cast sheet, cut from the picture that first drew them.
export function cropBox(bytes, box, { pad = 0.12, max = 768, quality = 90 } = {}) {
  const image = pixelsOf(bytes);
  if (!image || !Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return null;
  const { width, height, data } = image;
  const [a, b, c, d] = box.map(v => Math.max(0, Math.min(1, v)));
  if (c - a < 0.02 || d - b < 0.02) return null;
  const px = (c - a) * pad, py = (d - b) * pad;
  const x0 = Math.floor(Math.max(0, a - px) * width), y0 = Math.floor(Math.max(0, b - py) * height);
  const x1 = Math.ceil(Math.min(1, c + px) * width), y1 = Math.ceil(Math.min(1, d + py) * height);
  const cropW = x1 - x0, cropH = y1 - y0;
  const scale = Math.min(1, max / Math.max(cropW, cropH));
  const outW = Math.max(1, Math.round(cropW * scale)), outH = Math.max(1, Math.round(cropH * scale));
  const pixels = resample(data, width, x0, y0, cropW, cropH, outW, outH);
  return { bytes: Buffer.from(encode({ data: pixels, width: outW, height: outH }, quality).data), w: outW, h: outH };
}
