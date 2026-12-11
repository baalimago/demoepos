// The floor plan as a picture, for the painter. The same drawing the desk shows (walls, door
// swings, windows, a metre ruler, north up), with nothing written on it but short tags: A, B
// for areas, D1 for a door, W1 for a window, P1 for an opening or path, T1 for a fixed thing,
// X1 for something the story changed, 1, 2, 3 for people, and the camera with its field of
// view. What each tag stands for goes to the painter in words (planIndex). Drawn pixel by
// pixel here, because the deploy has no drawing library; encoded with the vendored JPEG encoder.
import encode from './vendor/jpeg-encoder.cjs';
import { GRID, pointOf, viewSide } from './level.mjs';

const CELL = 96, LEFT = 64, TOP = 56, RIGHT = 24, BOTTOM = 72;
export const PLAN_SIZE = { w: LEFT + GRID.w * CELL + RIGHT, h: TOP + GRID.h * CELL + BOTTOM };
const DIRS = { n: [0, -1], ne: [1, -1], e: [1, 0], se: [1, 1], s: [0, 1], sw: [-1, 1], w: [-1, 0], nw: [-1, -1] };
const EDGE = [196, 188, 172], INK = [23, 32, 43], PAPER = [251, 248, 239], FAINT = [221, 214, 195], WHITE = [255, 255, 255], GROUND = [228, 234, 214], WINDOW = [18, 115, 168], CHANGE = [180, 35, 24], THING = [214, 208, 190], SHADE = [232, 230, 222];
export const PEOPLE = [[194, 65, 12], [14, 116, 144], [124, 58, 237], [21, 128, 61], [190, 24, 93], [29, 78, 216], [161, 98, 7], [71, 85, 105], [15, 118, 110], [157, 23, 77]];
export const PEOPLE_WORDS = ['orange', 'teal', 'violet', 'green', 'pink', 'blue', 'ochre', 'grey', 'sea-green', 'crimson'];

// A 5 by 7 dot font: digits, capitals and a full stop are all the plan ever writes.
const FONT = {
  0: '01110 10001 10011 10101 11001 10001 01110', 1: '00100 01100 00100 00100 00100 00100 01110', 2: '01110 10001 00001 00010 00100 01000 11111', 3: '11110 00001 00001 01110 00001 00001 11110',
  4: '00010 00110 01010 10010 11111 00010 00010', 5: '11111 10000 11110 00001 00001 10001 01110', 6: '00110 01000 10000 11110 10001 10001 01110', 7: '11111 00001 00010 00100 01000 01000 01000',
  8: '01110 10001 10001 01110 10001 10001 01110', 9: '01110 10001 10001 01111 00001 00010 01100',
  A: '01110 10001 10001 11111 10001 10001 10001', B: '11110 10001 10001 11110 10001 10001 11110', C: '01110 10001 10000 10000 10000 10001 01110', D: '11110 10001 10001 10001 10001 10001 11110',
  E: '11111 10000 10000 11110 10000 10000 11111', F: '11111 10000 10000 11110 10000 10000 10000', G: '01110 10001 10000 10111 10001 10001 01111', H: '10001 10001 10001 11111 10001 10001 10001',
  I: '01110 00100 00100 00100 00100 00100 01110', J: '00111 00010 00010 00010 00010 10010 01100', K: '10001 10010 10100 11000 10100 10010 10001', L: '10000 10000 10000 10000 10000 10000 11111',
  M: '10001 11011 10101 10101 10001 10001 10001', N: '10001 11001 10101 10011 10001 10001 10001', O: '01110 10001 10001 10001 10001 10001 01110', P: '11110 10001 10001 11110 10000 10000 10000',
  Q: '01110 10001 10001 10001 10101 10010 01101', R: '11110 10001 10001 11110 10100 10010 10001', S: '01111 10000 10000 01110 00001 00001 11110', T: '11111 00100 00100 00100 00100 00100 00100',
  U: '10001 10001 10001 10001 10001 10001 01110', V: '10001 10001 10001 10001 10001 01010 00100', W: '10001 10001 10001 10101 10101 11011 10001', X: '10001 10001 01010 00100 01010 10001 10001',
  Y: '10001 10001 01010 00100 00100 00100 00100', Z: '11111 00001 00010 00100 01000 10000 11111', '.': '00000 00000 00000 00000 00000 01100 01100', '=': '00000 00000 11111 00000 11111 00000 00000',
};

function canvas(w, h, fill) {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i += 1) { data[i * 4] = fill[0]; data[i * 4 + 1] = fill[1]; data[i * 4 + 2] = fill[2]; data[i * 4 + 3] = 255; }
  const dot = (x, y, c) => { x = Math.round(x); y = Math.round(y); if (x < 0 || y < 0 || x >= w || y >= h) return; const i = (y * w + x) * 4; data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2]; };
  const rect = (x, y, rw, rh, c) => { for (let j = Math.round(y); j < Math.round(y + rh); j += 1) for (let i = Math.round(x); i < Math.round(x + rw); i += 1) dot(i, j, c); };
  const disc = (cx, cy, r, c) => { for (let j = -Math.ceil(r); j <= r; j += 1) for (let i = -Math.ceil(r); i <= r; i += 1) if (i * i + j * j <= r * r) dot(cx + i, cy + j, c); };
  // A line of a given thickness; `dash` is [on, off] in pixels.
  const line = (x1, y1, x2, y2, c, thick = 1, dash = null) => {
    const length = Math.hypot(x2 - x1, y2 - y1), steps = Math.max(1, Math.ceil(length));
    for (let s = 0; s <= steps; s += 1) {
      if (dash && (s % (dash[0] + dash[1])) >= dash[0]) continue;
      const x = x1 + (x2 - x1) * s / steps, y = y1 + (y2 - y1) * s / steps;
      if (thick <= 1) dot(x, y, c); else rect(x - thick / 2, y - thick / 2, thick, thick, c);
    }
  };
  const frame = (x, y, rw, rh, c, thick) => { rect(x - thick / 2, y - thick / 2, rw + thick, thick, c); rect(x - thick / 2, y + rh - thick / 2, rw + thick, thick, c); rect(x - thick / 2, y - thick / 2, thick, rh + thick, c); rect(x + rw - thick / 2, y - thick / 2, thick, rh + thick, c); };
  // A filled triangle, by testing each pixel of its box.
  const triangle = (p, q, r, c) => {
    const side = (a, b, x, y) => (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
    for (let y = Math.floor(Math.min(p[1], q[1], r[1])); y <= Math.max(p[1], q[1], r[1]); y += 1) for (let x = Math.floor(Math.min(p[0], q[0], r[0])); x <= Math.max(p[0], q[0], r[0]); x += 1) {
      const a = side(p, q, x, y), b = side(q, r, x, y), d = side(r, p, x, y);
      if ((a >= 0 && b >= 0 && d >= 0) || (a <= 0 && b <= 0 && d <= 0)) dot(x, y, c);
    }
  };
  // Words in the dot font, centred on (cx, cy); `size` is the pixels per dot.
  const write = (cx, cy, value, c, size = 2, align = 'middle') => {
    const chars = String(value).toUpperCase().split(''), width = chars.length * 6 * size - size;
    let x = align === 'middle' ? cx - width / 2 : align === 'end' ? cx - width : cx;
    for (const char of chars) {
      const rows = FONT[char]?.split(' ');
      if (rows) rows.forEach((row, j) => [...row].forEach((bit, i) => { if (bit === '1') rect(x + i * size, cy - 3.5 * size + j * size, size, size, c); }));
      x += 6 * size;
    }
  };
  return { data, w, h, dot, rect, disc, line, frame, triangle, write };
}

const X = value => LEFT + value * CELL, Y = value => TOP + value * CELL;
const metres = value => (Number.isInteger(value) ? String(value) : value.toFixed(1));

// The tags of a plan, the same on the desk and in the picture. Area letters skip the ones
// other tags begin with (D door, W window, P path, T thing, X change), so no tag reads as another.
const AREA_TAGS = 'ABEFGHJKLM';
export function tagsOf(level) {
  const count = { D: 0, W: 0, P: 0 };
  return {
    areas: level.areas.map((area, index) => ({ tag: AREA_TAGS[index], area })),
    exits: level.exits.map(exit => { const kind = exit.kind === 'window' ? 'W' : exit.kind === 'door' || exit.kind === 'gate' || exit.kind === 'hatch' ? 'D' : 'P'; count[kind] += 1; return { tag: `${kind}${count[kind]}`, exit }; }),
    things: (level.things || []).map((thing, index) => ({ tag: `T${index + 1}`, thing })),
    marks: (level.marks || []).map((mark, index) => ({ tag: `X${index + 1}`, mark })),
  };
}

// Draws the plan, and the staging of one panel on it when given: the people and things always,
// the camera only with `camera` (the director's choice on the Levels tab; the words of the
// brief say where the camera is either way). Returns JPEG bytes.
// With `positions`, also where the picture put the camera, each person and each fixed thing, in
// grid squares: the low-poly layout render (blockout.mjs) stands everything exactly there, so the
// plan and the render can never disagree (the 3D sketch of 0.47 spread people its own way).
export function planPicture(level, stage = null, { camera = true, positions = false } = {}) {
  let eyeAt = null;
  const thingsAt = [];
  const c = canvas(PLAN_SIZE.w, PLAN_SIZE.h, PAPER), tags = tagsOf(level);
  // Nothing on the plan may cover anything else: each tag and marker takes a circle, and one
  // that would overlap is moved outward on a spiral until it is clear, staying inside `box`.
  const taken = [];
  const free = (x, y, r, box = null) => {
    for (let step = 0; step < 400; step += 1) {
      const turn = step * 0.62, out = step ? 6 + step * 2.2 : 0;
      const px = x + Math.cos(turn) * out, py = y + Math.sin(turn) * out;
      const inside = !box || (px - r >= box[0] && px + r <= box[2] && py - r >= box[1] && py + r <= box[3]);
      if (inside && taken.every(other => Math.hypot(other[0] - px, other[1] - py) >= other[2] + r + 3)) { taken.push([px, py, r]); return [px, py]; }
    }
    taken.push([x, y, r]);
    return [x, y];
  };
  const boxOf = area => [X(area.x) + 8, Y(area.y) + 8, X(area.x + area.w) - 8, Y(area.y + area.h) - 8];
  for (let x = 0; x <= GRID.w; x += 1) { c.line(X(x), Y(0), X(x), Y(GRID.h), FAINT); c.line(X(x), Y(0) - 10, X(x), Y(0), INK, 2); c.write(X(x), Y(0) - 26, metres(x * level.cell), INK, 2); }
  for (let y = 0; y <= GRID.h; y += 1) { c.line(X(0), Y(y), X(GRID.w), Y(y), FAINT); c.line(X(0) - 10, Y(y), X(0), Y(y), INK, 2); c.write(X(0) - 16, Y(y), metres(y * level.cell), INK, 2, 'end'); }
  const bar = Y(GRID.h) + 38;
  c.rect(X(0), bar - 5, CELL, 10, INK); c.frame(X(1), bar - 5, CELL, 10, INK, 2);
  c.write(X(2) + 14, bar, `${metres(level.cell * 2)} M`, INK, 2, 'start');
  c.write(X(4), bar, `1 SQUARE = ${metres(level.cell)} M`, INK, 2, 'start');
  c.line(X(GRID.w) - 20, bar + 20, X(GRID.w) - 20, bar - 22, INK, 3); c.triangle([X(GRID.w) - 30, bar - 12], [X(GRID.w) - 10, bar - 12], [X(GRID.w) - 20, bar - 28], INK); c.write(X(GRID.w) - 48, bar, 'N', INK, 3);

  const labels = [];
  for (const { tag, area } of tags.areas.filter(item => item.area.kind === 'outside')) {
    c.rect(X(area.x) + 1, Y(area.y) + 1, area.w * CELL - 1, area.h * CELL - 1, GROUND);
    for (const [x1, y1, x2, y2] of [[0, 0, 1, 0], [0, 1, 1, 1], [0, 0, 0, 1], [1, 0, 1, 1]]) c.line(X(area.x + x1 * area.w), Y(area.y + y1 * area.h), X(area.x + x2 * area.w), Y(area.y + y2 * area.h), [123, 135, 148], 2, [10, 8]);
    labels.push({ tag, area, ink: [91, 102, 115] });
  }
  // The edges of outdoor ground: a hatched band, outside the ground, where something solid bounds it.
  const owner = (x, y) => level.areas.find(area => x >= area.x && x < area.x + area.w && y >= area.y && y < area.y + area.h);
  for (const { area } of tags.areas.filter(item => item.area.kind === 'outside' && item.area.edges)) {
    for (const [side, what] of Object.entries(area.edges)) {
      if (/^\s*(open|nothing|none|open ground)\b/i.test(what)) continue;
      const cells = side === 'n' || side === 's' ? Array.from({ length: area.w }, (_, i) => [area.x + i, side === 'n' ? area.y - 1 : area.y + area.h]) : Array.from({ length: area.h }, (_, i) => [side === 'w' ? area.x - 1 : area.x + area.w, area.y + i]);
      for (const [cx, cy] of cells) {
        if (owner(cx, cy)) continue;
        const band = 0.28 * CELL, x0 = side === 'e' ? X(cx) : side === 'w' ? X(cx + 1) - band : X(cx), y0 = side === 's' ? Y(cy) : side === 'n' ? Y(cy + 1) - band : Y(cy);
        const w = side === 'n' || side === 's' ? CELL : band, h = side === 'n' || side === 's' ? band : CELL;
        c.rect(x0, y0, w, h, EDGE);
        for (let j = 0; j < h; j += 1) for (let i = 0; i < w; i += 1) if ((Math.round(x0 + i) + Math.round(y0 + j)) % 12 < 2) c.dot(x0 + i, y0 + j, INK);
      }
    }
  }
  for (const { tag, area } of tags.areas.filter(item => item.area.kind !== 'outside')) {
    c.rect(X(area.x), Y(area.y), area.w * CELL, area.h * CELL, WHITE);
    c.frame(X(area.x), Y(area.y), area.w * CELL, area.h * CELL, INK, 8);
    labels.push({ tag, area, ink: INK });
  }
  for (const { tag, exit } of tags.exits) {
    if (!exit.at) continue;
    const across = exit.side === 'n' || exit.side === 's', gap = 0.62 * CELL, x = X(exit.at.x), y = Y(exit.at.y);
    const a = across ? [x - gap / 2, y] : [x, y - gap / 2], b = across ? [x + gap / 2, y] : [x, y + gap / 2];
    const inward = { n: [0, 1], s: [0, -1], w: [1, 0], e: [-1, 0] }[exit.side];
    if (level.areas.some(area => area.kind !== 'outside' && (area.id === exit.a || area.id === exit.b))) c.line(a[0], a[1], b[0], b[1], WHITE, 12);
    if (exit.kind === 'window') {
      const off = across ? [0, 4] : [4, 0];
      for (const sign of [-1, 1]) c.line(a[0] + off[0] * sign, a[1] + off[1] * sign, b[0] + off[0] * sign, b[1] + off[1] * sign, WINDOW, 3);
    } else if (exit.kind === 'door' || exit.kind === 'gate' || exit.kind === 'hatch') {
      const tip = [a[0] + inward[0] * gap, a[1] + inward[1] * gap];
      c.line(a[0], a[1], tip[0], tip[1], INK, 3);
      // The swing: a quarter circle about the hinge, from the leaf's tip to the far jamb.
      const from = Math.atan2(tip[1] - a[1], tip[0] - a[0]), to = Math.atan2(b[1] - a[1], b[0] - a[0]);
      let sweep = to - from; if (sweep > Math.PI) sweep -= 2 * Math.PI; if (sweep < -Math.PI) sweep += 2 * Math.PI;
      for (let s = 0; s <= 40; s += 1) if (s % 4 < 2) c.rect(a[0] + Math.cos(from + sweep * s / 40) * gap - 1, a[1] + Math.sin(from + sweep * s / 40) * gap - 1, 2, 2, INK);
    } else {
      for (const end of [a, b]) c.line(end[0] - (across ? 0 : 8), end[1] - (across ? 8 : 0), end[0] + (across ? 0 : 8), end[1] + (across ? 8 : 0), INK, 3);
    }
    const [tx, ty] = free(Math.min(PLAN_SIZE.w - 24, Math.max(LEFT + 22, x - inward[0] * 26)), Math.min(Y(GRID.h) - 14, Math.max(TOP + 14, y - inward[1] * 22)), 21);
    const ink = exit.kind === 'window' ? WINDOW : INK;
    c.rect(tx - 20, ty - 12, 40, 24, PAPER); c.frame(tx - 20, ty - 12, 40, 24, ink, 2); c.write(tx, ty, tag, ink, 2);
  }
  // Marked things go where the plan puts them, or as near as they can without covering another.
  const spot = (areaId, where, r) => {
    const area = level.areas.find(item => item.id === areaId), at = pointOf(level, areaId, where);
    return area && at ? free(X(at.x), Y(at.y), r, boxOf(area)) : null;
  };
  if (camera && stage?.camera && DIRS[stage.camera.facing]) {
    const eye = spot(stage.camera.area, stage.camera.spot, 18);
    eyeAt = eye;
    if (eye) {
      const [fx, fy] = DIRS[stage.camera.facing], angle = Math.atan2(fy, fx), reach = (level.areas.find(area => area.id === stage.camera.area)?.kind === 'outside' ? 7 : 3.4) * CELL, spread = 62 * Math.PI / 180;
      // The view is drawn inside the camera's own area only: a wall stops it.
      // Outdoors it runs on across open ground, into every outdoor area it reaches.
      const room = level.areas.find(area => area.id === stage.camera.area);
      const within = area => (x, y) => x >= X(area.x) && x <= X(area.x + area.w) && y >= Y(area.y) && y <= Y(area.y + area.h);
      const open = room.kind === 'outside' ? level.areas.filter(area => area.kind === 'outside') : [room];
      const inside = (x, y) => open.some(area => within(area)(x, y));
      const ray = t => { let d = 0; while (d < reach && inside(eye[0] + Math.cos(t) * (d + 2), eye[1] + Math.sin(t) * (d + 2))) d += 2; return d; };
      for (const offset of [-spread, spread]) { const d = ray(angle + offset); c.line(eye[0], eye[1], eye[0] + Math.cos(angle + offset) * d, eye[1] + Math.sin(angle + offset) * d, INK, 2, [14, 8]); }
      for (let s = 0; s <= 60; s += 1) if (s % 3 === 0) { const t = angle - spread + 2 * spread * s / 60; if (ray(t) >= reach) c.rect(eye[0] + Math.cos(t) * reach - 1, eye[1] + Math.sin(t) * reach - 1, 3, 3, INK); }
      const ux = Math.cos(angle), uy = Math.sin(angle), nx = -uy, ny = ux;
      c.disc(eye[0], eye[1], 15, INK);
      c.triangle([eye[0] + ux * 8, eye[1] + uy * 8], [eye[0] + ux * 30 + nx * 14, eye[1] + uy * 30 + ny * 14], [eye[0] + ux * 30 - nx * 14, eye[1] + uy * 30 - ny * 14], INK);
      c.disc(eye[0], eye[1], 5, WHITE);
    }
  }
  // People are placed first, so they sit nearest their true spot; things and changes make room.
  const placed = (stage?.who || []).map(one => spot(one.area, one.spot, 20));
  for (const { tag, area, ink } of labels) { const [x, y] = free(X(area.x) + 30, Y(area.y) + 30, 20, boxOf(area)); c.write(x, y, tag, ink, 4); }
  for (const { tag, thing } of tags.things) {
    const at = spot(thing.area, thing.spot, 20);
    if (!at) continue;
    thingsAt.push({ name: thing.name, area: thing.area, x: (at[0] - LEFT) / CELL, y: (at[1] - TOP) / CELL });
    c.rect(at[0] - 19, at[1] - 13, 38, 26, THING); c.frame(at[0] - 19, at[1] - 13, 38, 26, INK, 2); c.write(at[0], at[1], tag, INK, 2);
  }
  for (const { tag, mark } of tags.marks) {
    const at = spot(mark.area, mark.spot, 22);
    if (!at) continue;
    c.triangle([at[0] - 24, at[1]], [at[0] + 24, at[1]], [at[0], at[1] - 20], CHANGE); c.triangle([at[0] - 24, at[1]], [at[0] + 24, at[1]], [at[0], at[1] + 20], CHANGE);
    c.write(at[0], at[1], tag, WHITE, 2);
  }
  (stage?.who || []).forEach((one, index) => {
    const at = placed[index];
    if (!at) return;
    const colour = PEOPLE[index % PEOPLE.length];
    if (one.facing && DIRS[one.facing]) {
      const [gx, gy] = DIRS[one.facing], length = Math.hypot(gx, gy), ux = gx / length, uy = gy / length, nx = -uy, ny = ux;
      c.triangle([at[0] + ux * 32, at[1] + uy * 32], [at[0] + ux * 14 + nx * 11, at[1] + uy * 14 + ny * 11], [at[0] + ux * 14 - nx * 11, at[1] + uy * 14 - ny * 11], colour);
    }
    c.disc(at[0], at[1], 18, WHITE); c.disc(at[0], at[1], 16, colour); c.write(at[0], at[1], String(index + 1), WHITE, 3);
  });
  const bytes = Buffer.from(encode({ data: c.data, width: c.w, height: c.h }, 92).data);
  if (!positions) return bytes;
  const grid = at => (at ? { x: (at[0] - LEFT) / CELL, y: (at[1] - TOP) / CELL } : null);
  return { bytes, eye: grid(eyeAt), people: placed.map(grid), things: thingsAt };
}

// What every tag in the picture stands for, in words, for the painter's brief.
// The short key for the lean brief: the picture speaks for itself, so only what it cannot say
// (who each numbered disc is, what each area letter is) and how to stand in it.
export function planKey(level, stage, at) {
  const tags = tagsOf(level);
  return [
    `FLOOR PLAN: attached image number ${at} is a floor plan seen from above (north up, ruler in metres). Read it, never copy it. The black wedge is the camera: paint the scene as seen from there at eye level, looking along the wedge, inside its dashed lines. Doors, windows, walls and people appear in the picture where the plan puts them.`,
    `Areas: ${tags.areas.map(({ tag, area }) => `${tag} = ${area.name}`).join('; ')}.`,
    tags.areas.some(({ area }) => area.edges) ? `Hatched bands are what bounds outdoor ground; draw exactly that there and nothing else: ${tags.areas.filter(({ area }) => area.edges).map(({ tag, area }) => `${tag}: ${Object.entries(area.edges).map(([side, what]) => `${{ n: 'north', e: 'east', s: 'south', w: 'west' }[side]} ${what}`).join(', ')}`).join('; ')}. Where the plan shows no band and no area, keep it plain: snow, sky or distance.` : '',
    stage?.who?.length ? `Numbered discs: ${stage.who.map((one, index) => `${index + 1} = ${one.name}`).join('; ')}. The arrowhead on a disc is the way it faces.` : '',
    'Nothing of the plan itself goes into the picture: no top-down view, grid, tags, numbers or discs.',
  ].filter(Boolean);
}

export function planIndex(level, stage, at, { camera: marked = true } = {}) {
  const tags = tagsOf(level), name = id => tags.areas.find(item => item.area.id === id)?.tag || '?';
  const camera = stage?.camera ? tags.areas.find(item => item.area.id === stage.camera.area) : null;
  return [
    `FLOOR PLAN. Attached image number ${at} is a technical floor plan of this place, seen from straight above, with north at the top and a ruler in metres along the top and the left edge (one grid square is ${metres(level.cell)} m). It is a map for you to read, not a picture to copy.`,
    `How to read it: rooms are white with thick black walls; outdoor ground is pale green with a dashed edge. A gap in a wall with a thin leaf and a dotted quarter circle is a door; a blue double line is a window; a plain gap with two ticks is an opening or a path. Grey boxes are fixed things; red diamonds are things the story changed.${marked && camera ? ' The black disc with a white dot and a black wedge is the camera: the wedge points the way the camera looks, and the two dashed lines (and the dotted arc, where no wall stops them) bound what it sees.' : ''} Each numbered coloured disc is one person or thing in the scene, and its small arrowhead shows which way it faces.`,
    `Areas: ${tags.areas.map(({ tag, area }) => `${tag} = ${area.name} (${metres(area.w * level.cell)} m wide, ${metres(area.h * level.cell)} m deep)`).join('; ')}.`,
    tags.exits.length ? `Ways through: ${tags.exits.map(({ tag, exit }) => `${tag} = ${exit.name}${exit.look ? ` (${exit.look.replace(/\.$/, '')})` : ''}, between ${name(exit.a)} and ${exit.b ? name(exit.b) : exit.to || 'off the plan'}`).join('; ')}.` : '',
    tags.things.length ? `Fixed things: ${tags.things.map(({ tag, thing }) => `${tag} = ${thing.name}`).join('; ')}.` : '',
    tags.marks.length ? `Changed by the story: ${tags.marks.map(({ tag, mark }) => `${tag} = ${mark.what}`).join('; ')}.` : '',
    stage?.who?.length ? `In the scene: ${stage.who.map((one, index) => `${index + 1} (${PEOPLE_WORDS[index % PEOPLE_WORDS.length]}) = ${one.name}`).join('; ')}.` : '',
    camera ? `How to use it: ${marked ? `stand where the camera stands in area ${camera.tag} and look along its wedge` : `the camera stands where the STAGING above says, in area ${camera.tag}; find that spot on the plan and look the way it says`}. Draw the scene from that eye-level position: what lies inside the field of view is in the picture, nearer markers larger and in front, a marker left of the line of sight on the left of the frame, one right of it on the right; walls, doors and windows appear where they are on the plan. Whatever is outside the field of view or behind a wall is not in the picture. In this place the camera always looks ${{ n: 'north', e: 'east', s: 'south', w: 'west' }[viewSide(level, camera.area.id)]}, so each door stays on the same side of the frame from panel to panel.` : '',
    'Never paint the plan itself or anything from it: no top-down view, no grid, no ruler, no tags, numbers, letters, coloured discs or arrows. The finished picture shows the scene as a person standing at the camera would see it.',
  ].filter(Boolean);
}
