// Where the lettering goes inside one panel. Pure geometry, no DOM, so it runs in the page and
// in the tests. Everything is in pixels of the panel as shown.
//
// A comic panel is read like a page: top-left first, then right, then down. So the items (the
// caption, then the lines in the order they are spoken) are placed in that order, each one
// below or to the right of the ones before it. Nothing may cover a face; bodies and props are
// spared where possible; a bubble sits near its speaker, preferably above them.

const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const grow = (r, by) => ({ x: r.x - by, y: r.y - by, w: r.w + 2 * by, h: r.h + 2 * by });
const centre = r => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

// Is b read after a? Either it starts clearly lower, or it sits to the right on the same row.
export function after(a, b) {
  if (b.y >= a.y + a.h * 0.6) return true;
  return b.x >= a.x + a.w * 0.6 && b.y >= a.y - 4;
}

// Distance between two rectangles (0 when they touch or overlap).
function apart(a, b) {
  const dx = Math.max(0, a.x - (b.x + b.w), b.x - (a.x + a.w));
  const dy = Math.max(0, a.y - (b.y + b.h), b.y - (a.y + a.h));
  return Math.hypot(dx, dy);
}

function crosses(from, to, rect) {
  for (let i = 1; i < 24; i += 1) {
    const x = from.x + (to.x - from.x) * i / 24, y = from.y + (to.y - from.y) * i / 24;
    if (x > rect.x && x < rect.x + rect.w && y > rect.y && y < rect.y + rect.h) return true;
  }
  return false;
}

// items: [{ w, h, kind: 'caption' | 'bubble', face: rect | null }] in reading order.
// keep:  [{ kind: 'face' | 'figure' | 'object', x, y, w, h }]
// Returns [{ x, y }] per item, or null when they cannot all go in without covering a face
// or burying the picture.
// spill: how many pixels a bubble may hang over the panel's edge, as bubbles do in print.
export function placeLetters({ W, H, items, keep, pad = 10, spill = 0 }) {
  if (!items.length) return [];
  const area = items.reduce((sum, item) => sum + item.w * item.h, 0);
  if (area > W * H * 0.33) return null;
  if (items.some(item => item.w > W - 2 * pad + 2 * spill || item.h > H - 2 * pad + 2 * spill)) return null;
  const faces = keep.filter(k => k.kind === 'face');
  const diag = Math.hypot(W, H);
  const steps = (from, to, n) => (to <= from ? [from] : Array.from({ length: n }, (_, i) => from + (to - from) * i / (n - 1)));

  let beam = [{ cost: 0, spots: [] }];
  items.forEach((item, index) => {
    const out = item.kind === 'bubble' ? spill : 0, outX = Math.min(out, item.w * 0.3), outY = Math.min(out, item.h * 0.4);
    const xs = steps(out ? -outX : pad, W - item.w - (out ? -outX : pad), out ? 13 : 11), ys = steps(out ? -outY : pad, H - item.h - (out ? -outY : pad), 41);
    let spots = [];
    if (item.kind === 'caption') {
      // A caption is a box in a corner: the top ones, or any corner when it is alone in the panel.
      const corners = [[xs[0], ys[0]], [xs.at(-1), ys[0]]];
      if (items.length === 1) corners.push([xs[0], ys.at(-1)], [xs.at(-1), ys.at(-1)]);
      spots = corners.map(([x, y]) => ({ x, y }));
    } else {
      for (const y of ys) for (const x of xs) spots.push({ x, y });
    }
    const next = [];
    for (const spot of spots) {
      const rect = { x: spot.x, y: spot.y, w: item.w, h: item.h };
      if (faces.some(face => overlap(grow(rect, 5), face) > 0)) continue;
      let own = 0;
      for (const k of keep) if (k.kind !== 'face') own += overlap(rect, k) / (W * H) * (k.kind === 'object' ? 14 : 5);
      own += rect.y / H * 0.9 + (index === 0 ? rect.x / W * 0.3 : 0);
      // With room to hang over the edge, the less of the picture a bubble covers the better.
      if (out) own += overlap(rect, { x: 0, y: 0, w: W, h: H }) / (W * H) * 2.5;
      if (item.face) {
        const gap = apart(rect, item.face);
        own += gap / diag * 5;
        if (rect.y + rect.h / 2 > item.face.y + item.face.h) own += 0.8; // bubbles belong above the mouth, not under the chin
        const from = centre(rect), to = centre(item.face);
        if (faces.some(face => face !== item.face && crosses(from, to, face))) own += 2.5;
      }
      for (const state of beam) {
        let ok = true;
        for (let j = 0; j < state.spots.length && ok; j += 1) {
          const other = { ...state.spots[j], w: items[j].w, h: items[j].h };
          if (overlap(grow(rect, 4), other) > 0 || !after(other, rect)) ok = false;
          // No tail may run through another piece of lettering.
          else if (item.face && crosses(centre(rect), centre(item.face), grow(other, 3))) ok = false;
          else if (items[j].face && crosses(centre(other), centre(items[j].face), grow(rect, 3))) ok = false;
        }
        if (ok) next.push({ cost: state.cost + own, spots: [...state.spots, spot] });
      }
    }
    next.sort((a, b) => a.cost - b.cost);
    beam = next.slice(0, 240);
  });
  return beam.length ? beam[0].spots.map(spot => ({ x: Math.round(spot.x), y: Math.round(spot.y) })) : null;
}

// The tail of a bubble: a thin triangle from inside the bubble's edge toward the speaker's
// face, stopping short of it. Returns three points [[x, y], ...] or null when the bubble
// already sits against the face.
export function tailOf(rect, face, size = 7) {
  const c = centre(rect), f = centre(face);
  const length = Math.hypot(f.x - c.x, f.y - c.y);
  if (length < 1) return null;
  const dx = (f.x - c.x) / length, dy = (f.y - c.y) / length;
  const reach = (w, h) => Math.min(Math.abs(dx) > 1e-6 ? w / 2 / Math.abs(dx) : Infinity, Math.abs(dy) > 1e-6 ? h / 2 / Math.abs(dy) : Infinity);
  const out = reach(rect.w, rect.h);              // where the line leaves the bubble
  const gap = length - reach(face.w, face.h) - out; // from the bubble's edge to the face's edge
  if (gap < 5) return null;
  const tip = out + Math.min(gap - 3, Math.max(16, gap * 0.6), size * 12);
  const base = Math.max(0, out - size * 1.6);
  const bx = c.x + dx * base, by = c.y + dy * base;
  return [
    [bx - dy * size, by + dx * size],
    [bx + dy * size, by - dx * size],
    [c.x + dx * tip, c.y + dy * tip],
  ].map(([x, y]) => [Math.round(x * 10) / 10, Math.round(y * 10) / 10]);
}

// Vision boxes are fractions of the picture; the frame shows it with object-fit: cover.
export function toFrame(box, W, H, naturalW, naturalH) {
  const scale = naturalW && naturalH ? Math.max(W / naturalW, H / naturalH) : 0;
  const shownW = scale ? naturalW * scale : W, shownH = scale ? naturalH * scale : H;
  const offX = (W - shownW) / 2, offY = (H - shownH) / 2;
  const [x0, y0, x1, y1] = box;
  return { x: offX + x0 * shownW, y: offY + y0 * shownH, w: (x1 - x0) * shownW, h: (y1 - y0) * shownH };
}
