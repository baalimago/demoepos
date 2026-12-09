// Crops a painted picture to its panel's shape and makes smaller copies of it, so a phone is
// not sent a desktop-sized file. Pure JavaScript (vendored jpeg-js): the deploy has no native
// image library. Works on JPEG only; anything else is served as it came.
import decode from './vendor/jpeg-decoder.cjs';
import encode from './vendor/jpeg-encoder.cjs';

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

// One copy at an exact size (centre-cropped), for link previews. Null when it is not a JPEG.
export function makeCopy(bytes, w, h, quality = 85) {
  if (!(bytes[0] === 0xff && bytes[1] === 0xd8)) return null;
  let image;
  try { image = decode(bytes, { useTArray: true, maxMemoryUsageInMB: 384, maxResolutionInMP: 30 }); } catch { return null; }
  const { width, height, data } = image;
  let cropW = width, cropH = Math.round(width * h / w);
  if (cropH > height) { cropH = height; cropW = Math.round(height * w / h); }
  const outW = Math.min(w, cropW), outH = Math.round(outW * h / w);
  const pixels = resample(data, width, Math.floor((width - cropW) / 2), Math.floor((height - cropH) / 2), cropW, cropH, outW, outH);
  return { bytes: encode({ data: pixels, width: outW, height: outH }, quality).data, w: outW, h: outH };
}

// aspect is width / height of the panel. Returns [{ bytes, w, h }] from small to large, or
// null when the picture is not a JPEG we can read (the caller then serves the original).
export function makeVariants(bytes, aspect, quality = 82) {
  if (!(bytes[0] === 0xff && bytes[1] === 0xd8)) return null;
  let image;
  try { image = decode(bytes, { useTArray: true, maxMemoryUsageInMB: 384, maxResolutionInMP: 30 }); } catch { return null; }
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
