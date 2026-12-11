// The shot as a rough 3D sketch ("previz"), worked out from the floor plan and one panel's
// staging: what the camera itself would see, at eye height, with grey walls, open doorways,
// windows, a tiled floor and a plain coloured mannequin for every person in view. An image
// model reads a perspective sketch far more reliably than a top-down plan: it only has to
// paint over the composition, not turn a map round in its head (Lorentz, 2026-12-11: the
// pictures did not follow the plans). Drawn pixel by pixel with a z-buffer, like plan-image.mjs.
import encode from './vendor/jpeg-encoder.cjs';
import { pointOf } from './level.mjs';
import { PEOPLE, PEOPLE_WORDS } from './plan-image.mjs';

const DIRS = { n: [0, -1], ne: [1, -1], e: [1, 0], se: [1, 1], s: [0, 1], sw: [-1, 1], w: [-1, 0], nw: [-1, -1] };
const EYE = 1.55, WALL = 2.7, DOOR_TOP = 2.1, SILL = 0.9, WINDOW_TOP = 2.0;
// Horizontal field of view per shot size, in degrees. Nearer shots narrow the view on the same spot.
const FOV = { wide: 84, full: 72, medium: 56 };
// Door frames get their own colours, so the brief can say which opening is which door.
export const DOOR_COLOURS = [[234, 179, 8], [220, 38, 38], [37, 99, 235], [22, 163, 74], [147, 51, 234], [236, 72, 153]];
export const DOOR_WORDS = ['yellow', 'red', 'blue', 'green', 'purple', 'pink'];
const SKY_TOP = [176, 196, 214], SKY_LOW = [222, 230, 236], CEILING = [206, 203, 196], ROOM_FLOOR = [196, 186, 170], OUT_FLOOR = [214, 220, 222], VOID = [150, 150, 150];
const WALL_INK = [168, 166, 160], THING = [150, 120, 92], BACKDROP = [128, 136, 150];

const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const shade = (c, k) => [c[0] * k, c[1] * k, c[2] * k];
// Small creatures and machines are not drawn as grown people.
const SMALL = /\b(gnome|cat|dog|rat|mouse|bird|crow|fox|child|kid|toddler|baby|imp|sprite|ferret|rabbit|owl)s?\b/i;
const MACHINE = /\b(automaton|robot|droid|machine|delivery box|cart|drone|plough|plow|vehicle|car|truck|sled|sledge)s?\b/i;
// What shape a mannequin takes, from the name or, when the engine knows it, the look.
let looks = new Map();
const shapeOf = name => { const head = String(looks.get(String(name).toLowerCase()) || name).split(/[,.;]/)[0]; return MACHINE.test(head) || MACHINE.test(name) ? 'machine' : SMALL.test(head) || SMALL.test(name) ? 'small' : 'person'; };
const crowd = name => /\b(patrons|crowd|people|guards|customers|diners|villagers|soldiers|men|women|children|onlookers|staff|mob|townsfolk)\b/i.test(name);

export function previzSize(wide) { return wide ? { w: 1024, h: 576 } : { w: 704, h: 880 }; }

// Wall pieces of every room, in metres, with the ways through cut out of them.
function walls(level) {
  const cell = level.cell, out = [];
  const gapOf = exit => Math.min(exit.kind === 'window' ? 1.6 : 1.3, cell * 0.62);
  const doorIndex = new Map(level.exits.filter(exit => exit.kind !== 'window').map((exit, index) => [exit.id, index]));
  for (const area of level.areas.filter(item => item.kind !== 'outside')) {
    const x0 = area.x * cell, y0 = area.y * cell, x1 = (area.x + area.w) * cell, y1 = (area.y + area.h) * cell;
    for (const [ax, ay, bx, by] of [[x0, y0, x1, y0], [x0, y1, x1, y1], [x0, y0, x0, y1], [x1, y0, x1, y1]]) {
      const horizontal = ay === by, len = horizontal ? bx - ax : by - ay;
      // The exits on this wall, as [from, to] along it.
      const cuts = level.exits.filter(exit => exit.at && (exit.a === area.id || exit.b === area.id)).map(exit => {
        const px = exit.at.x * cell, py = exit.at.y * cell;
        const on = horizontal ? Math.abs(py - ay) < 0.01 && px > ax && px < bx : Math.abs(px - ax) < 0.01 && py > ay && py < by;
        if (!on) return null;
        const mid = horizontal ? px - ax : py - ay, half = gapOf(exit) / 2;
        return { from: mid - half, to: mid + half, exit };
      }).filter(Boolean).sort((p, q) => p.from - q.from);
      let at = 0;
      const piece = (from, to, kind, exit = null) => {
        if (to - from < 0.01) return;
        const p = horizontal ? [ax + from, ay] : [ax, ay + from], q = horizontal ? [ax + to, ay] : [ax, ay + to];
        out.push({ p, q, kind, exit, colour: exit && doorIndex.has(exit.id) ? DOOR_COLOURS[doorIndex.get(exit.id) % DOOR_COLOURS.length] : null, light: horizontal ? 1 : 0.86 });
      };
      for (const cut of cuts) { piece(at, cut.from, 'wall'); piece(cut.from, cut.to, cut.exit.kind === 'window' ? 'window' : 'door', cut.exit); at = cut.to; }
      piece(at, len, 'wall');
    }
  }
  // Outdoor ground on a small plan (a street, an alley, a yard) is closed in by whatever the plan
  // does not show: other buildings, fences. Drawn as a taller, darker backdrop along every edge
  // where the ground meets nothing, except where a path leads off the plan. Open country
  // (large squares) is left open to the horizon.
  if (cell <= 6) {
    const owner = (x, y) => level.areas.find(area => x >= area.x && x < area.x + area.w && y >= area.y && y < area.y + area.h) || null;
    for (const area of level.areas.filter(item => item.kind === 'outside')) {
      const offPaths = level.exits.filter(exit => exit.a === area.id && !exit.b && exit.at);
      const edges = [];
      for (let x = area.x; x < area.x + area.w; x += 1) { edges.push([x, area.y, x + 1, area.y, x, area.y - 1, 'n']); edges.push([x, area.y + area.h, x + 1, area.y + area.h, x, area.y + area.h, 's']); }
      for (let y = area.y; y < area.y + area.h; y += 1) { edges.push([area.x, y, area.x, y + 1, area.x - 1, y, 'w']); edges.push([area.x + area.w, y, area.x + area.w, y + 1, area.x + area.w, y, 'e']); }
      for (const [x1, y1, x2, y2, nx, ny, side] of edges) {
        if (owner(nx, ny)) continue;
        if (offPaths.some(exit => exit.side === side && exit.at.x >= Math.min(x1, x2) - 0.01 && exit.at.x <= Math.max(x1, x2) + 0.01 && exit.at.y >= Math.min(y1, y2) - 0.01 && exit.at.y <= Math.max(y1, y2) + 0.01)) continue;
        out.push({ p: [x1 * cell, y1 * cell], q: [x2 * cell, y2 * cell], kind: 'backdrop', exit: null, colour: null, light: y1 === y2 ? 1 : 0.86 });
      }
    }
  }
  return out;
}

// Where a ray from `o` along `d` meets segment p-q: { t (distance along d), u (0..1 along the segment) } or null.
function hit(o, d, p, q) {
  const ex = q[0] - p[0], ey = q[1] - p[1], den = d[0] * ey - d[1] * ex;
  if (Math.abs(den) < 1e-9) return null;
  const wx = p[0] - o[0], wy = p[1] - o[1];
  const t = (wx * ey - wy * ex) / den, u = (wx * d[1] - wy * d[0]) / den;
  return t > 0.05 && u >= 0 && u <= 1 ? { t, u } : null;
}

// Draws one panel's shot. `size` is the shot size (wide, full or medium; nearer shots get none).
// Returns { bytes, people: [{ name, colour }], doors: [{ name, colour, look }] } or null.
export function previzPicture(level, stage, { size = 'wide', wide = true, cast = [] } = {}) {
  looks = new Map(cast.map(one => [String(one.name).toLowerCase(), one.look || '']));
  if (!level || !stage?.camera || !DIRS[stage.camera.facing] || !FOV[size]) return null;
  const cell = level.cell, start = pointOf(level, stage.camera.area, stage.camera.spot);
  if (!start) return null;
  const { w: W, h: H } = previzSize(wide);
  const [fx0, fy0] = DIRS[stage.camera.facing], fl = Math.hypot(fx0, fy0), f = [fx0 / fl, fy0 / fl], r = [-f[1], f[0]];
  // The camera stands back against the wall behind it, as far as its own area allows, so a wide shot takes in the room.
  const room = level.areas.find(area => area.id === stage.camera.area);
  let eye = [start.x * cell, start.y * cell];
  if (size === 'wide' || size === 'full') {
    const inside = (x, y) => x > room.x * cell + 0.35 && x < (room.x + room.w) * cell - 0.35 && y > room.y * cell + 0.35 && y < (room.y + room.h) * cell - 0.35;
    let back = 0;
    while (back < 3 && inside(eye[0] - f[0] * (back + 0.1), eye[1] - f[1] * (back + 0.1))) back += 0.1;
    eye = [eye[0] - f[0] * back, eye[1] - f[1] * back];
  }
  // A nearer shot moves in along the line of sight until the nearest person in front is at
  // the distance that shot size frames them at; a wide shot never stands further than 8 m off.
  const reach = { wide: 8, full: 5.5, medium: 3.6 }[size];
  const ahead = (stage.who || []).filter(one => one.area !== 'gone').map(one => pointOf(level, one.area, one.spot)).filter(Boolean)
    .map(at => { const vx = at.x * cell - eye[0], vy = at.y * cell - eye[1], t = vx * f[0] + vy * f[1], s = vx * r[0] + vy * r[1]; return t > 1.2 && Math.abs(s) < t * 1.2 ? t : Infinity; });
  const nearest = Math.min(...ahead);
  if (Number.isFinite(nearest) && nearest > reach) eye = [eye[0] + f[0] * (nearest - reach), eye[1] + f[1] * (nearest - reach)];
  const focal = (W / 2) / Math.tan((FOV[size] * Math.PI / 180) / 2), horizon = H * (wide ? 0.5 : 0.42);
  const data = new Uint8Array(W * H * 4), z = new Float32Array(W * H).fill(Infinity);
  const put = (x, y, c, depth = 0) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = y * W + x;
    if (depth > z[i]) return;
    z[i] = depth; data[i * 4] = c[0]; data[i * 4 + 1] = c[1]; data[i * 4 + 2] = c[2]; data[i * 4 + 3] = 255;
  };
  const areaAt = (x, y) => level.areas.find(area => x >= area.x * cell && x < (area.x + area.w) * cell && y >= area.y * cell && y < (area.y + area.h) * cell) || null;
  const roomCam = room.kind !== 'outside';
  const fog = (c, t) => mix(c, [235, 235, 232], Math.min(0.55, t / 60));

  // Floor and ceiling (or sky), pixel by pixel.
  for (let y = 0; y < H; y += 1) {
    const dy = (y + 0.5 - horizon) / focal;
    for (let x = 0; x < W; x += 1) {
      const dx = (x + 0.5 - W / 2) / focal, d = [f[0] + r[0] * dx, f[1] + r[1] * dx];
      if (dy > 0) {
        const t = EYE / dy, px = eye[0] + d[0] * t, py = eye[1] + d[1] * t, area = areaAt(px, py);
        let c = area ? (area.kind === 'outside' ? OUT_FLOOR : ROOM_FLOOR) : VOID;
        // A metre grid on the ground gives the painter the depth.
        const gx = px - Math.floor(px), gy = py - Math.floor(py), line = 0.025 * Math.max(1, t / 3);
        if (gx < line || gy < line) c = shade(c, 0.82);
        put(x, y, fog(c, t), Infinity);
      } else {
        const up = -dy, t = up > 0 ? (WALL - EYE) / up : Infinity, px = eye[0] + d[0] * t, py = eye[1] + d[1] * t;
        const area = roomCam && Number.isFinite(t) ? areaAt(px, py) : null;
        put(x, y, area && area.kind !== 'outside' ? fog(CEILING, t) : mix(SKY_LOW, SKY_TOP, Math.min(1, up * 2.2)), Infinity);
      }
    }
  }
  for (let i = 0; i < W * H; i += 1) z[i] = 1e9; // ground and sky lie behind everything

  // Walls, column by column, every piece the ray meets (the z-buffer sorts them).
  const pieces = walls(level);
  for (let x = 0; x < W; x += 1) {
    const dx = (x + 0.5 - W / 2) / focal, d = [f[0] + r[0] * dx, f[1] + r[1] * dx];
    for (const piece of pieces) {
      const h = hit(eye, d, piece.p, piece.q);
      if (!h) continue;
      const t = h.t, len = Math.hypot(piece.q[0] - piece.p[0], piece.q[1] - piece.p[1]), along = h.u * len;
      const yAt = height => Math.round(horizon - (height - EYE) / t * focal);
      const base = fog(shade(WALL_INK, piece.light), t);
      const frame = piece.colour ? fog(piece.colour, t) : fog([90, 110, 140], t);
      const edge = Math.min(along, len - along) < 0.09;
      const span = (from, to, c) => { for (let y = Math.max(0, yAt(to)); y < Math.min(H, yAt(from)); y += 1) put(x, y, c, t); };
      if (piece.kind === 'backdrop') {
        span(0, 5.5, fog(shade(BACKDROP, piece.light), t));
      } else if (piece.kind === 'wall') {
        span(0, WALL, base);
        span(0, 0.12, shade(base, 0.8));
      } else if (piece.kind === 'door') {
        span(DOOR_TOP, WALL, base);
        span(DOOR_TOP - 0.1, DOOR_TOP, frame);
        if (edge) span(0, DOOR_TOP, frame);
      } else {
        span(0, SILL, base); span(WINDOW_TOP, WALL, base);
        span(SILL, SILL + 0.06, frame); span(WINDOW_TOP - 0.06, WINDOW_TOP, frame);
        if (edge || Math.abs(along - len / 2) < 0.03) span(SILL, WINDOW_TOP, frame);
        // Glass: a faint blue over whatever lies beyond, drawn after the rest (below).
        piece.glass = piece.glass || [];
        piece.glass.push([x, yAt(WINDOW_TOP), yAt(SILL), t]);
      }
    }
  }

  // A projected point: [screen x, screen y, depth] or null when behind the camera.
  const project = (px, py, height) => {
    const vx = px - eye[0], vy = py - eye[1], t = vx * f[0] + vy * f[1];
    if (t < 0.3) return null;
    const s = vx * r[0] + vy * r[1];
    return [W / 2 + s / t * focal, horizon - (height - EYE) / t * focal, t];
  };
  // An upright box (fixed things), drawn as its front face with a lighter top.
  const box = (cx, cy, width, depth, height, colour) => {
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => [cx + a * width / 2, cy + b * depth / 2]);
    const pts = corners.flatMap(([px, py]) => [project(px, py, 0), project(px, py, height)]).filter(Boolean);
    if (pts.length < 8) return;
    const x0 = Math.max(0, Math.floor(Math.min(...pts.map(p => p[0])))), x1 = Math.min(W - 1, Math.ceil(Math.max(...pts.map(p => p[0]))));
    const near = Math.min(...pts.map(p => p[2]));
    const topY = x => Math.min(...pts.filter((_, i) => i % 2 === 1).map(p => p[1])), lowY = Math.max(...pts.filter((_, i) => i % 2 === 0).map(p => p[1]));
    const roof = Math.max(...pts.filter((_, i) => i % 2 === 1).map(p => p[1]));
    for (let x = x0; x <= x1; x += 1) for (let y = Math.max(0, Math.floor(topY(x))); y < Math.min(H, lowY); y += 1) put(x, y, fog(y < roof ? shade(colour, 1.15) : colour, near), near);
  };
  for (const thing of level.things) {
    if (thing.area !== stage.camera.area && !level.areas.find(area => area.id === thing.area && area.kind === 'outside' && room.kind === 'outside')) continue;
    const at = pointOf(level, thing.area, thing.spot), area = level.areas.find(item => item.id === thing.area);
    if (!at || !area) continue;
    // A thing on the same spot as a person stands to one side of them, inside its area, so it does not hide them.
    let tx = at.x * cell, ty = at.y * cell;
    if ((stage.who || []).some(one => { const p = one.area !== 'gone' && pointOf(level, one.area, one.spot); return p && Math.hypot(p.x * cell - tx, p.y * cell - ty) < 1; })) {
      const lo = [area.x * cell + 0.5, area.y * cell + 0.5], hi = [(area.x + area.w) * cell - 0.5, (area.y + area.h) * cell - 0.5];
      const shift = side => [Math.min(hi[0], Math.max(lo[0], tx + r[0] * side)), Math.min(hi[1], Math.max(lo[1], ty + r[1] * side))];
      const [a, b] = [shift(1.6), shift(-1.6)];
      [tx, ty] = Math.hypot(a[0] - tx, a[1] - ty) >= Math.hypot(b[0] - tx, b[1] - ty) ? a : b;
      if (Math.hypot(tx - at.x * cell, ty - at.y * cell) < 0.6) { tx = Math.min(hi[0], Math.max(lo[0], tx + f[0] * 2)); ty = Math.min(hi[1], Math.max(lo[1], ty + f[1] * 2)); }
    }
    if (at) box(tx, ty, Math.min(1.6, cell * 0.7), Math.min(0.9, cell * 0.45), /counter|table|bench|desk|crate|box|bin|stove|cart/i.test(thing.name) ? 0.95 : 1.3, THING);
  }

  // People: plain mannequins in their colour, facing where the staging says.
  const people = [];
  // People who share a spot stand side by side across the view, not inside one another.
  const share = new Map();
  (stage.who || []).forEach((one, index) => { if (one.area !== 'gone') { const key = `${one.area}|${one.spot}`; share.set(key, [...(share.get(key) || []), index]); } });
  (stage.who || []).forEach((one, index) => {
    if (one.area === 'gone') return;
    const at = pointOf(level, one.area, one.spot);
    if (!at) return;
    const group = share.get(`${one.area}|${one.spot}`), slot = group.indexOf(index) - (group.length - 1) / 2;
    const colour = PEOPLE[index % PEOPLE.length], form = shapeOf(one.name), tall = form === 'small' ? 0.55 : form === 'machine' ? 0.95 : 1.75;
    const spots = crowd(one.name) ? [[-0.55, 0], [0.5, 0.25], [0, -0.45]] : [[0, 0]];
    let shown = false;
    for (const [ox0, oy0] of spots) {
      const ox = ox0 + r[0] * slot * 0.9, oy = oy0 + r[1] * slot * 0.9;
      const px = at.x * cell + ox, py = at.y * cell + oy, foot = project(px, py, 0), top = project(px, py, tall);
      if (form === 'machine') {
        // A machine or a vehicle: a squat box, with a lighter front when it faces the camera.
        if (!foot || foot[0] < -200 || foot[0] > W + 200) continue;
        shown = true;
        const [gx, gy] = DIRS[one.facing] || [0, 0], gl = Math.hypot(gx, gy) || 1, toward = -(gx * f[0] + gy * f[1]) / gl;
        box(px, py, 0.9, 0.9, tall, colour);
        if (toward > 0.3) { const mid = project(px - f[0] * 0.46, py - f[1] * 0.46, tall * 0.62); if (mid) { const k = focal / mid[2] * 0.18; for (let y = Math.round(mid[1] - k); y < mid[1] + k; y += 1) for (let x = Math.round(mid[0] - k * 1.5); x < mid[0] + k * 1.5; x += 1) put(x, y, [235, 245, 255], mid[2] - 0.5); } }
        continue;
      }
      if (!foot || !top) continue;
      const t = foot[2], scale = focal / t, bodyW = 0.46 * scale, head = 0.11 * tall * scale;
      const cx = foot[0], yFoot = foot[1], yTop = top[1];
      if (cx < -bodyW || cx > W + bodyW) continue;
      shown = true;
      const neck = yTop + head * 2.1;
      // Body: a rounded column from the feet to the neck.
      for (let y = Math.max(0, Math.floor(neck)); y < Math.min(H, Math.ceil(yFoot)); y += 1) {
        const k = (y - neck) / Math.max(1, yFoot - neck), half = bodyW / 2 * (k < 0.15 ? 0.75 + k * 1.6 : k > 0.55 ? 0.82 : 1);
        for (let x = Math.floor(cx - half); x <= Math.ceil(cx + half); x += 1) put(x, y, shade(colour, x < cx - half + 2 || x > cx + half - 2 ? 0.7 : 1), t - 0.01);
      }
      // Legs: a dark gap up the middle of the lower third.
      for (let y = Math.floor(yFoot - (yFoot - neck) * 0.4); y < Math.min(H, Math.ceil(yFoot)); y += 1) for (let x = Math.floor(cx - Math.max(1, bodyW * 0.04)); x <= Math.ceil(cx + Math.max(1, bodyW * 0.04)); x += 1) put(x, y, shade(colour, 0.45), t - 0.02);
      // Head, and on it which way the figure faces: eyes and a nose when the face shows, none from behind.
      const hy = yTop + head;
      for (let j = -Math.ceil(head); j <= head; j += 1) for (let i = -Math.ceil(head); i <= head; i += 1) if (i * i + j * j <= head * head) put(Math.round(cx + i), Math.round(hy + j), shade(colour, 1.12), t - 0.02);
      if (one.facing && DIRS[one.facing]) {
        const [gx, gy] = DIRS[one.facing], gl = Math.hypot(gx, gy);
        const toward = -(gx * f[0] + gy * f[1]) / gl, across = (gx * r[0] + gy * r[1]) / gl;
        const dot = (ox, oy, rad, c) => { for (let j = -rad; j <= rad; j += 1) for (let i = -rad; i <= rad; i += 1) if (i * i + j * j <= rad * rad) put(Math.round(cx + ox + i), Math.round(hy + oy + j), c, t - 0.03); };
        const eyeR = Math.max(1, Math.round(head * 0.16));
        if (toward > -0.3) {
          const shift = across * head * 0.55;
          if (toward > 0.3) { dot(shift - head * 0.35, -head * 0.1, eyeR, [255, 255, 255]); dot(shift + head * 0.35, -head * 0.1, eyeR, [255, 255, 255]); }
          else dot(shift + Math.sign(across) * head * 0.25, -head * 0.1, eyeR, [255, 255, 255]);
          // The nose points the way the head is turned.
          for (let s = 0; s < head * 0.45; s += 1) dot(shift + Math.sign(across || 0.001) * (Math.abs(across) > 0.3 ? head * 0.55 + s * 0.6 : 0), head * 0.25, Math.max(1, Math.round(eyeR * 0.8)), shade(colour, 0.6));
        } else {
          // Seen from behind: a dark cap of hair over the head.
          for (let j = -Math.ceil(head); j <= head * 0.4; j += 1) for (let i = -Math.ceil(head); i <= head; i += 1) if (i * i + j * j <= head * head) put(Math.round(cx + i), Math.round(hy + j), shade(colour, 0.55), t - 0.025);
        }
      }
    }
    if (shown) people.push({ name: one.name, colour: PEOPLE_WORDS[index % PEOPLE_WORDS.length] });
  });

  // Window glass over everything behind it.
  for (const piece of pieces) for (const [x, yTop, yLow, t] of piece.glass || []) for (let y = Math.max(0, yTop); y < Math.min(H, yLow); y += 1) {
    const i = y * W + x;
    if (z[i] < t - 0.01) continue;
    data[i * 4] = data[i * 4] * 0.7 + 120 * 0.3; data[i * 4 + 1] = data[i * 4 + 1] * 0.7 + 170 * 0.3; data[i * 4 + 2] = data[i * 4 + 2] * 0.7 + 220 * 0.3;
  }
  // The doors whose coloured frames the camera sees.
  const doors = level.exits.filter(exit => exit.kind !== 'window').map((exit, index) => ({ exit, index })).filter(({ exit }) => {
    if (!exit.at) return false;
    const p = project(exit.at.x * cell, exit.at.y * cell, 1);
    return p && p[0] > 0 && p[0] < W && pieces.some(piece => piece.exit === exit);
  }).map(({ exit, index }) => ({ name: exit.name, look: exit.look, colour: DOOR_WORDS[index % DOOR_WORDS.length] }));
  return { bytes: Buffer.from(encode({ data, width: W, height: H }, 90).data), people, doors };
}

// The painter's words for the sketch: what it is, how to use it, and who each colour is.
export function previzKey(sketch, at) {
  return [
    `LAYOUT SKETCH: attached image number ${at} is a rough 3D blockout of THIS shot, rendered from the camera's position at eye height: grey walls, darker blue-grey walls for the neighbouring buildings or fences the plan does not show, open doorways with coloured frames, a metre grid on the floor, brown blocks for furniture, and a plain coloured mannequin for each person. Keep its composition exactly: the camera height and direction, the perspective, which walls and doorways are where in the frame, where each mannequin stands, how big it is, and which way it faces (eyes and nose = face toward us; no face = back to us).`,
    'Paint over it as finished art in the STYLE: never copy its flat grey look, the floor grid, the frame colours or the mannequins themselves.',
    sketch.people.length ? `Mannequins (a coloured box is a machine): ${sketch.people.map(one => `${one.colour} = ${one.name}`).join('; ')}. Anyone else named above stands where it says in WHAT HAPPENS, but inside the layout of the sketch.` : 'Nobody stands in the sketch: place the people as WHAT HAPPENS says, inside its layout.',
    sketch.doors.length ? `Doorways: ${sketch.doors.map(door => `${door.colour} frame = ${door.name}${door.look ? ` (${door.look.replace(/\.$/, '')})` : ''}`).join('; ')}.` : '',
    'Add no doorway, window or wall that the sketch does not have.',
  ].filter(Boolean);
}
