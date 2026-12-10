// Weather and particles over a panel, drawn on a canvas.
//
// Every particle is moved by the same four things, which is what makes the motion read as air
// and not as a pattern: its own pull (gravity or heat), one shared wind with slow gusts, a
// curl-noise field (swirls that never bunch particles together), and a small stirring of the
// air where the reader's pointer passes (a tiny stable-fluids grid, after Jos Stam).
// The picture itself is read once at low resolution: its bright spots light the dust, and its
// strong horizontal edges are ledges where snow settles and rain splashes.
//
// Gentle by design: few particles, low opacity, nothing loops visibly, nothing runs off screen
// or on a hidden panel.

export const CANVAS_KINDS = ['rain', 'snow', 'fog', 'dust', 'sparks', 'embers', 'ash', 'fireflies', 'frost', 'wet', 'dark'];

const TAU = Math.PI * 2;
const rnd = (a = 1, b) => (b === undefined ? Math.random() * a : a + Math.random() * (b - a));
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// ---- sprites: soft dots painted once, stamped many times ----
const sprites = new Map();
function dot(rgb, core = 0.25) {
  const key = `${rgb}/${core}`;
  if (sprites.has(key)) return sprites.get(key);
  const c = document.createElement('canvas'); c.width = c.height = 48;
  const g = c.getContext('2d'); const grad = g.createRadialGradient(24, 24, 0, 24, 24, 24);
  grad.addColorStop(0, `rgba(${rgb},1)`); grad.addColorStop(core, `rgba(${rgb},.85)`); grad.addColorStop(1, `rgba(${rgb},0)`);
  g.fillStyle = grad; g.fillRect(0, 0, 48, 48);
  sprites.set(key, c); return c;
}
const stamp = (g, sprite, x, y, r, alpha) => { g.globalAlpha = alpha; g.drawImage(sprite, x - r, y - r, r * 2, r * 2); };

// ---- curl noise: the gradient of a few drifting sine waves, turned a quarter turn ----
const WAVES = [[1.0, 0.6, 0.23, 0.0, 1.0], [-0.7, 1.3, -0.17, 1.9, 0.7], [1.9, -1.1, 0.31, 4.1, 0.45], [-2.6, -2.2, -0.41, 2.7, 0.3]];
function curl(x, y, t, out) {
  let vx = 0, vy = 0;
  for (const [kx, ky, w, phase, amp] of WAVES) { const c = amp * Math.cos(kx * x + ky * y + w * t + phase); vx += c * ky; vy -= c * kx; }
  out[0] = vx * 0.5; out[1] = vy * 0.5;
}

// ---- the stirred air: a small grid solver that only wakes when something pushes it ----
const N = 26, ROW = N + 2;
function makeAir() { const size = ROW * ROW; return { u: new Float32Array(size), v: new Float32Array(size), u0: new Float32Array(size), v0: new Float32Array(size), p: new Float32Array(size), d: new Float32Array(size), energy: 0 }; }
function project(air) {
  const { u, v, p, d } = air;
  for (let j = 1; j <= N; j++) for (let i = 1; i <= N; i++) { const k = i + ROW * j; d[k] = -0.5 * (u[k + 1] - u[k - 1] + v[k + ROW] - v[k - ROW]); p[k] = 0; }
  for (let round = 0; round < 8; round++) for (let j = 1; j <= N; j++) for (let i = 1; i <= N; i++) { const k = i + ROW * j; p[k] = (d[k] + p[k - 1] + p[k + 1] + p[k - ROW] + p[k + ROW]) / 4; }
  for (let j = 1; j <= N; j++) for (let i = 1; i <= N; i++) { const k = i + ROW * j; u[k] -= 0.5 * (p[k + 1] - p[k - 1]); v[k] -= 0.5 * (p[k + ROW] - p[k - ROW]); }
}
function stepAir(air, dt) {
  const { u, v, u0, v0 } = air;
  project(air); u0.set(u); v0.set(v);
  const calm = Math.exp(-dt * 0.9); let most = 0;
  for (let j = 1; j <= N; j++) for (let i = 1; i <= N; i++) {
    const k = i + ROW * j;
    const x = clamp(i - dt * u0[k], 0.5, N + 0.5), y = clamp(j - dt * v0[k], 0.5, N + 0.5);
    const i0 = x | 0, j0 = y | 0, s = x - i0, r = y - j0, a = i0 + ROW * j0;
    u[k] = calm * ((1 - s) * ((1 - r) * u0[a] + r * u0[a + ROW]) + s * ((1 - r) * u0[a + 1] + r * u0[a + 1 + ROW]));
    v[k] = calm * ((1 - s) * ((1 - r) * v0[a] + r * v0[a + ROW]) + s * ((1 - r) * v0[a + 1] + r * v0[a + 1 + ROW]));
    const speed = Math.abs(u[k]) + Math.abs(v[k]); if (speed > most) most = speed;
  }
  project(air); air.energy = most;
}
function push(layer, x, y, dx, dy) { // a nudge at a point, in panel pixels
  const air = layer.air, ci = clamp(Math.round((x / layer.w) * N), 1, N), cj = clamp(Math.round((y / layer.h) * N), 1, N);
  const fx = clamp((dx / layer.w) * N * 9, -14, 14), fy = clamp((dy / layer.h) * N * 9, -14, 14);
  for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) {
    const a = ci + i, b = cj + j; if (a < 1 || a > N || b < 1 || b > N) continue;
    const fall = Math.exp(-(i * i + j * j) / 2.5), k = a + ROW * b; air.u[k] += fx * fall; air.v[k] += fy * fall;
  }
  air.energy = Math.max(air.energy, 1);
}
function airAt(layer, x, y, out) { // pixels a second
  const air = layer.air; if (air.energy < 0.02) { out[0] = out[1] = 0; return; }
  const gx = clamp((x / layer.w) * N, 0.5, N + 0.49), gy = clamp((y / layer.h) * N, 0.5, N + 0.49);
  const i0 = gx | 0, j0 = gy | 0, s = gx - i0, r = gy - j0, a = i0 + ROW * j0, { u, v } = air;
  out[0] = ((1 - s) * ((1 - r) * u[a] + r * u[a + ROW]) + s * ((1 - r) * u[a + 1] + r * u[a + 1 + ROW])) * (layer.w / N);
  out[1] = ((1 - s) * ((1 - r) * v[a] + r * v[a + ROW]) + s * ((1 - r) * v[a + 1] + r * v[a + 1 + ROW])) * (layer.h / N);
}

// ---- reading the picture: brightness and ledges on a small copy ----
const GW = 96;
function readPicture(img, w, h) {
  try {
    if (!img?.naturalWidth) return null;
    const gw = GW, gh = Math.max(8, Math.round((GW * h) / w));
    const c = document.createElement('canvas'); c.width = gw; c.height = gh;
    const g = c.getContext('2d', { willReadFrequently: true });
    // The page shows the picture with object-fit: cover, so lay it over the small copy the same way.
    // Only the picture's proportions are used: its size in pixels is not what a srcset image reports.
    const shape = img.naturalWidth / img.naturalHeight, dw = shape > gw / gh ? gh * shape : gw, dh = shape > gw / gh ? gh : gw / shape;
    g.drawImage(img, (gw - dw) / 2, (gh - dh) / 2, dw, dh);
    const px = g.getImageData(0, 0, gw, gh).data, lum = new Float32Array(gw * gh);
    for (let k = 0; k < gw * gh; k++) lum[k] = (0.2126 * px[k * 4] + 0.7152 * px[k * 4 + 1] + 0.0722 * px[k * 4 + 2]) / 255;
    const lights = findLights(px, gw, gh);
    // A ledge is a strong, fairly level edge: brightness changes sharply from the row above to the row below.
    const edge = new Float32Array(gw * gh), sorted = [];
    for (let y = Math.round(gh * 0.1) + 1; y < gh - 1; y++) for (let x = 1; x < gw - 1; x++) {
      const k = x + gw * y;
      const down = Math.abs(lum[k + gw - 1] + 2 * lum[k + gw] + lum[k + gw + 1] - lum[k - gw - 1] - 2 * lum[k - gw] - lum[k - gw + 1]);
      const side = Math.abs(lum[k - gw + 1] + 2 * lum[k + 1] + lum[k + gw + 1] - lum[k - gw - 1] - 2 * lum[k - 1] - lum[k + gw - 1]);
      edge[k] = down > side * 1.4 ? down : 0; if (edge[k] > 0) sorted.push(edge[k]);
    }
    sorted.sort((a, b) => a - b);
    const bar = Math.max(0.35, sorted[Math.floor(sorted.length * 0.93)] || 9);
    const ledge = new Uint8Array(gw * gh), columns = Array.from({ length: gw }, () => []);
    for (let y = 1; y < gh - 1; y++) for (let x = 1; x < gw - 1; x++) {
      const k = x + gw * y; if (edge[k] < bar || edge[k] < edge[k - gw] || edge[k] < edge[k + gw]) continue;
      if (edge[k - 1] < bar * 0.6 || edge[k + 1] < bar * 0.6) continue; // a ledge runs sideways; a speck of texture is not one
      ledge[k] = 1; columns[x].push(y);
    }
    return { gw, gh, lum, ledge, columns, lights, shadows: findShadows(lum, gw, gh, lights) };
  } catch { return null; } // a picture from elsewhere cannot be read; the weather still falls
}
// The lights in a picture: small, very bright patches (a lamp, a weld, a glowing eye), each with its own colour.
function findLights(px, gw, gh) {
  const size = gw * gh, value = new Float32Array(size); let mean = 0;
  for (let k = 0; k < size; k++) { value[k] = Math.max(px[k * 4], px[k * 4 + 1], px[k * 4 + 2]) / 255; mean += value[k]; }
  mean /= size;
  // A dimmer patch still counts as a light when it is strongly coloured: a lit window, a lamp down a corridor.
  for (let k = 0; k < size; k++) { const low = Math.min(px[k * 4], px[k * 4 + 1], px[k * 4 + 2]) / 255; if (value[k] >= Math.max(0.55, mean + 0.3) && value[k] < 0.8 && (value[k] - low) / value[k] > 0.45) value[k] = 0.8; }
  const bar = Math.max(0.8, mean + 0.3), seen = new Uint8Array(size), found = [], stack = [];
  for (let start = 0; start < size; start++) {
    if (seen[start] || value[start] < bar) continue;
    let area = 0, sx = 0, sy = 0, r = 0, g = 0, b = 0, peak = 0; stack.push(start); seen[start] = 1;
    while (stack.length) {
      const k = stack.pop(), x = k % gw, y = k / gw | 0; area++; sx += x; sy += y; r += px[k * 4]; g += px[k * 4 + 1]; b += px[k * 4 + 2]; if (value[k] > peak) peak = value[k];
      for (const next of [x > 0 ? k - 1 : -1, x < gw - 1 ? k + 1 : -1, k - gw, k + gw]) if (next >= 0 && next < size && !seen[next] && value[next] >= bar) { seen[next] = 1; stack.push(next); }
    }
    if (area < 2 || area > size * 0.025) continue; // a speck is noise; a large bright area is sky or steam, not a lamp
    const top = Math.max(r, g, b) / area || 1, tone = [r, g, b].map(c => Math.min(255, Math.round((c / area) * (255 / top) / 16) * 16));
    found.push({ x: (sx / area + 0.5) / gw, y: (sy / area + 0.5) / gh, size: Math.sqrt(area / Math.PI) / gw, weight: peak * Math.sqrt(area), rgb: tone.join(','), f1: rnd(0.5, 1.1), f2: rnd(1.7, 3.1), ph: rnd(TAU) });
  }
  return found.sort((a, b) => b.weight - a.weight).slice(0, 7);
}
// The deepest shadows of a dark picture: the darkest patches, well apart and away from the lights.
function findShadows(lum, gw, gh, lights) {
  let mean = 0; for (let k = 0; k < gw * gh; k++) mean += lum[k]; mean /= gw * gh;
  if (mean > 0.38) return []; // a bright picture has no darkness to deepen
  const cols = 8, rows = Math.max(3, Math.round((cols * gh) / gw)), cells = [];
  for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) {
    let sum = 0, count = 0;
    for (let y = Math.floor((row * gh) / rows); y < Math.floor(((row + 1) * gh) / rows); y++) for (let x = Math.floor((col * gw) / cols); x < Math.floor(((col + 1) * gw) / cols); x++) { sum += lum[x + gw * y]; count++; }
    const x = (col + 0.5) / cols, y = (row + 0.5) / rows;
    if (lights.every(light => Math.hypot(light.x - x, light.y - y) > 0.22)) cells.push({ x, y, dark: sum / count });
  }
  const picked = [];
  for (const cell of cells.sort((a, b) => a.dark - b.dark)) { if (cell.dark > mean) break; if (picked.every(p => Math.hypot(p.x - cell.x, p.y - cell.y) > 0.3)) picked.push({ ...cell, ph: rnd(TAU), fq: rnd(0.12, 0.26) }); if (picked.length === 4) break; }
  return picked;
}
// ...and those shadows slowly deepen and lift, drifting a little, so what stands in them is half lost.
function paintShadows(layer, g) {
  const shadows = layer.map?.shadows; if (!shadows?.length) return;
  const reach = Math.min(layer.w, layer.h);
  for (const shade of shadows) {
    curl(shade.x * 3 + shade.ph, shade.y * 3, layer.t * 0.15, tmp);
    stamp(g, SHADE, shade.x * layer.w + tmp[0] * 0.03 * reach, shade.y * layer.h + tmp[1] * 0.03 * reach, reach * 0.32, 0.3 + 0.22 * Math.sin(layer.t * shade.fq + shade.ph));
  }
}
// Every light breathes a soft glow of its own colour, a little unevenly, as a lamp does.
function paintLights(layer, g) {
  const lights = layer.map?.lights; if (!lights?.length) return;
  g.globalCompositeOperation = 'lighter';
  for (const light of lights) {
    const beat = 0.72 + 0.28 * (0.6 * Math.sin(layer.t * light.f1 + light.ph) + 0.4 * Math.sin(layer.t * light.f2 + light.ph * 2.3));
    const r = (light.size * layer.w * 3.6 + 14 * layer.u) * (0.9 + 0.14 * beat);
    stamp(g, dot(light.rgb, 0.08), light.x * layer.w, light.y * layer.h, r, 0.4 * beat);
    stamp(g, dot(light.rgb, 0.02), light.x * layer.w, light.y * layer.h, r * 2.8, 0.16 * beat);
  }
  g.globalCompositeOperation = 'source-over';
}
const lumAt = (layer, x, y) => { const m = layer.map; if (!m) return 0.5; return m.lum[clamp((x / layer.w) * m.gw | 0, 0, m.gw - 1) + m.gw * clamp((y / layer.h) * m.gh | 0, 0, m.gh - 1)]; };

// ---- the shared wind: a lean one way, slow swells, and now and then a gust ----
function windAt(layer, t, y) {
  const s = layer.seed, lean = layer.fx.wind === 'left' ? -1 : layer.fx.wind === 'right' ? 1 : 0;
  const lagged = t - (y / layer.h) * 0.6; // a gust reaches the top of the picture first
  const swell = 0.5 * Math.sin(lagged * 0.21 + s) + 0.3 * Math.sin(lagged * 0.47 + s * 2.3);
  const gust = Math.max(0, Math.sin(lagged * 0.11 + s * 5.1)) ** 8;
  return lean * (1 + 0.5 * gust) + swell * (lean ? 0.3 : 0.45) + (lean || (Math.sin(s * 9) > 0 ? 1 : -1)) * gust * 0.5;
}

// ---- the kinds ----
// Each kind says how many particles a panel of a given size carries, how one is born,
// how it moves and how the layer is painted. u is the panel's scale (1 at 600 px wide).
const tmp = [0, 0], tmp2 = [0, 0];
const SNOW = dot('255,255,255', 0.3), ASH = dot('205,200,195', 0.35), ASH_DARK = dot('70,66,64', 0.4), MOTE = dot('255,232,190', 0.2), FOG = dot('226,234,242', 0.05);
const EMBER = [dot('255,244,200', 0.3), dot('255,176,70', 0.3), dot('255,104,40', 0.3), dot('170,40,20', 0.3)], FIREFLY = dot('214,255,120', 0.18);

function fallBirth(layer, p, first, opts) {
  const { w, h } = layer;
  p.z = Math.random() ** 1.6 * 0.75 + 0.25; // most flakes are far, a few are near
  p.x = rnd(-0.1 * w, 1.1 * w); p.y = first ? rnd(-0.05 * h, h) : -8 - rnd(h * 0.08);
  p.r = (opts.r0 + p.z * opts.r1) * layer.u; p.fall = (opts.v0 + p.z * opts.v1) * layer.u * rnd(0.85, 1.15);
  p.a = opts.a0 + p.z * opts.a1; p.wx = 0; p.land = undefined; p.drift = null; p.ph = rnd(TAU); p.fq = rnd(0.5, 1.5); p.sway = rnd(4, 13) * layer.u * opts.sway; p.spin = rnd(0.6, 1.4);
}
function fallMove(layer, p, dt, t, opts) {
  const { u } = layer;
  curl(p.x / (150 * u), p.y / (150 * u), t * opts.churn, tmp); airAt(layer, p.x, p.y, tmp2);
  p.wx += (windAt(layer, t, p.y) * opts.wind * u * (0.5 + p.z) - p.wx) * Math.min(1, dt * (0.8 + p.z)); // light things catch up slowly
  p.x += (p.wx + tmp[0] * opts.swirl * u * p.spin + Math.sin(t * p.fq + p.ph) * p.sway + tmp2[0]) * dt;
  p.y += (p.fall + tmp[1] * opts.swirl * 0.5 * u + tmp2[1]) * dt;
  if (p.y > layer.h + 10 || p.x < -0.15 * layer.w || p.x > 1.15 * layer.w) fallBirth(layer, p, false, opts);
}
const SNOW_OPTS = { r0: 0.8, r1: 2.5, v0: 16, v1: 46, a0: 0.36, a1: 0.6, sway: 1, wind: 60, swirl: 16, churn: 0.5 };
const ASH_OPTS = { r0: 0.6, r1: 1.7, v0: 7, v1: 20, a0: 0.3, a1: 0.45, sway: 1.5, wind: 34, swirl: 26, churn: 0.7 };

// Where the floor is in the picture, as the height it starts at for every column across. The
// picture check marks it for new chapters; for the rest it is read off the picture: the floor
// begins at the highest level edge in the bottom quarter, evened out along the picture.
function floorOf(layer) {
  const cols = GW, floor = new Float32Array(cols), { h } = layer, m = layer.map;
  if (layer.groundBoxes?.length) {
    for (let c = 0; c < cols; c++) { const x = (c + 0.5) / cols; let top = Infinity; for (const [x0, y0, x1] of layer.groundBoxes) if (x >= x0 && x <= x1) top = Math.min(top, y0 * h); floor[c] = top; }
    return floor;
  }
  const raw = new Float32Array(cols).fill(0.9);
  if (m) for (let c = 0; c < cols; c++) { const ys = m.columns[c].filter(y => y > m.gh * 0.76 && y < m.gh * 0.97); if (ys.length) raw[c] = Math.min(...ys) / m.gh; }
  for (let c = 0; c < cols; c++) { const near = Array.from(raw.slice(Math.max(0, c - 8), c + 9)).sort(); floor[c] = near[near.length >> 1] * h; }
  return floor;
}
// ---- lying snow ----
// Snow that has come to rest lies in blankets, not dots: along a ledge it is one smooth cap, thickest
// in the middle of the span and thinning to nothing at the ends, bright on top and blue-grey in its
// own shadow underneath; on the ground it lies in low, long drifts. Every blanket is a row of
// heights that the flakes add to and that slumps toward its neighbours, so it stays smooth.
// Blankets form in three places: on the floor painted in the picture, on the picture's long level
// ledges, and on top of the captions and speech bubbles. Never on a person.
function onPerson(layer, x, y, loose = 0) {
  for (const subject of layer.keep || []) {
    if (subject.kind !== 'figure' && subject.kind !== 'face') continue;
    const [x0, y0, x1, y1] = subject.box, fx = x / layer.w, fy = y / layer.h;
    if (fx > x0 - loose && fx < x1 + loose && fy > y0 - loose && fy < y1 + loose) return true;
  }
  return false;
}
function blanket(xs, base, most, deep = 1) { return { xs, base, h: new Float32Array(xs.length), most, deep, top: Math.min(...base), foot: Math.max(...base) }; }
function addSnow(cap, x, amount) {
  const n = cap.xs.length; let i = clamp(Math.round(((x - cap.xs[0]) / (cap.xs[n - 1] - cap.xs[0] || 1)) * (n - 1)), 0, n - 1);
  for (let hop = 0; hop < 4; hop++) { const next = i + (Math.random() < 0.5 ? -1 : 1); if (next >= 0 && next < n && cap.h[next] < cap.h[i] - 0.15) i = next; else break; } // it rolls to a lower place
  const limit = cap.most * Math.sin((Math.PI * (i + 0.5)) / n) ** (cap.ground ? 1.3 : 0.7); // thin at the ends of the span
  if (cap.h[i] >= limit) return;
  cap.h[i] += amount;
  for (let k = Math.max(1, i - 4); k < Math.min(n - 1, i + 5); k++) cap.h[k] += ((cap.h[k - 1] + cap.h[k + 1]) / 2 - cap.h[k]) * 0.4;
}
function buildBlankets(layer) {
  const { w, h, u } = layer, m = layer.map, caps = [];
  // the floor: a few long drifts lying across it, small and thin far back, broad up front
  const floor = layer.floor = floorOf(layer);
  for (let tries = 0, made = 0; tries < 40 && made < clamp(Math.round(w / (30 * u)), 7, 20); tries++) {
    const x = rnd(0.03, 0.97) * w, top = floor[clamp((x / w) * GW | 0, 0, GW - 1)]; if (!(top < h)) continue;
    const deep = Math.random() ** 0.8, y = top + (h - top) * (0.08 + 0.9 * deep), half = (9 + 22 * deep) * u * rnd(0.7, 1.3);
    if (onPerson(layer, x, y, 0.02) || onPerson(layer, x - half, y) || onPerson(layer, x + half, y)) continue;
    const n = Math.max(7, Math.round((half * 2) / (3 * u))), xs = Float32Array.from({ length: n }, (_, i) => x - half + (i / (n - 1)) * half * 2);
    caps.push({ ...blanket(xs, new Float32Array(n).fill(y), (4 + 10 * deep) * u, deep), ground: true }); made++;
  }
  // the ledges: runs of level edge at least a twentieth of the picture long, none of them on a person
  if (m) {
    const used = new Uint8Array(m.gw * m.gh), cw = w / m.gw, ch = h / m.gh;
    for (let y = 2; y < m.gh * 0.9; y++) for (let x = 1; x < m.gw - 1; x++) {
      if (!m.ledge[x + m.gw * y] || used[x + m.gw * y]) continue;
      const run = []; let cx = x, cy = y;
      for (;;) { used[cx + m.gw * cy] = 1; run.push([cx, cy]); const next = [0, -1, 1].map(d => cy + d).find(ny => ny > 0 && ny < m.gh && m.ledge[cx + 1 + m.gw * ny] && !used[cx + 1 + m.gw * ny]); if (next === undefined || cx + 1 >= m.gw - 1) break; cx++; cy = next; }
      if (run.length < 5 || run.some(([rx, ry]) => onPerson(layer, (rx + 0.5) * cw, (ry + 0.5) * ch, 0.03))) continue;
      const xs = Float32Array.from(run, ([rx]) => (rx + 0.5) * cw), base = Float32Array.from(run, ([, ry], i) => ((run[Math.max(0, i - 1)][1] + ry + run[Math.min(run.length - 1, i + 1)][1]) / 3 + 0.5) * ch);
      caps.push(blanket(xs, base, clamp(2 + run.length * 0.22, 2.5, 5.5) * u));
    }
  }
  layer.caps = caps;
}
function lettering(layer) { // the tops of the captions and bubbles, measured now and then, since they can move
  if (layer.t - (layer.topsAt ?? -9) < 1.5) return layer.tops;
  layer.topsAt = layer.t; layer.tops = [];
  const frame = layer.art.parentElement, box = layer.canvas.getBoundingClientRect(), u = layer.u; if (!frame) return layer.tops;
  frame.querySelectorAll('.caption, .bubble').forEach((letter, index) => {
    const r = letter.getBoundingClientRect(); if (r.width < 30 || getComputedStyle(letter).opacity === '0') return;
    const round = Math.min(parseFloat(getComputedStyle(letter).borderTopLeftRadius) || 0, r.height / 2), x0 = r.left - box.left + round * 0.6, x1 = r.right - box.left - round * 0.6, y = r.top - box.top;
    if (y < 6 * u || x1 - x0 < 20) return; // nothing lies on a caption pressed against the top of the frame
    const key = `${index}:${Math.round(x0)}:${Math.round(y)}`, n = Math.max(6, Math.round((x1 - x0) / (4 * u)));
    layer.tops.push(layer.onLetters[key] ||= blanket(Float32Array.from({ length: n }, (_, i) => x0 + (i / (n - 1)) * (x1 - x0)), new Float32Array(n).fill(y + 0.5), 4.5 * u));
  });
  return layer.tops;
}
function landOn(layer, p) { // does this flake come to rest on a ledge or on the lettering?
  if (p.z < 0.4) return false;
  for (const group of [lettering(layer), layer.caps || []]) for (const cap of group) {
    if (cap.ground || p.x < cap.xs[0] || p.x > cap.xs[cap.xs.length - 1] || p.y < cap.top - 4 || p.y > cap.foot + 3) continue;
    const i = clamp(Math.round(((p.x - cap.xs[0]) / (cap.xs[cap.xs.length - 1] - cap.xs[0])) * (cap.xs.length - 1)), 0, cap.xs.length - 1);
    if (Math.abs(p.y - (cap.base[i] - cap.h[i])) > 2.5 * layer.u) continue;
    addSnow(cap, p.x, (0.5 + p.z * 0.6) * layer.u); return true;
  }
  return false;
}
function paintBlankets(layer, g) {
  const u = layer.u;
  for (const cap of [...(layer.caps || []), ...(layer.tops || [])]) {
    const n = cap.xs.length; let most = 0; for (let i = 0; i < n; i++) if (cap.h[i] > most) most = cap.h[i];
    if (most < 0.35 * u) continue;
    const flat = cap.ground ? 0.85 : 1, show = Math.min(1, most / (1.2 * u)); // ground drifts are seen at a slant
    // its own shadow first: a soft dark line under the overhang
    g.globalAlpha = 0.32 * show; g.strokeStyle = '#000'; g.lineWidth = 1.4 * u; g.lineCap = 'round'; g.beginPath();
    for (let i = 0; i < n; i++) if (cap.h[i] > 0.3 * u) { const y = cap.base[i] + (cap.ground ? cap.h[i] * 0.3 : 0) + 1.1 * u; g.moveTo(cap.xs[i] - 2 * u, y); g.lineTo(cap.xs[i] + 2 * u, y); }
    g.stroke();
    const shade = g.createLinearGradient(0, cap.top - most * flat, 0, cap.foot + 1.5 * u);
    shade.addColorStop(0, 'rgb(250,252,255)'); shade.addColorStop(0.55, 'rgb(232,240,250)'); shade.addColorStop(1, 'rgb(158,176,202)');
    g.globalAlpha = 0.97 * show; g.fillStyle = shade; g.beginPath();
    g.moveTo(cap.xs[0] - 1.5 * u, cap.base[0] + 0.8 * u);
    for (let i = 0; i < n; i++) { // a smooth rounded top through the heights
      const x = cap.xs[i], y = cap.base[i] - cap.h[i] * flat, nx = i < n - 1 ? cap.xs[i + 1] : x + 1.5 * u, ny = i < n - 1 ? cap.base[i + 1] - cap.h[i + 1] * flat : cap.base[i] + 0.8 * u;
      if (i === 0) g.quadraticCurveTo(x - 1.5 * u, y, x, y);
      g.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2);
    }
    g.lineTo(cap.xs[n - 1] + 1.5 * u, cap.base[n - 1] + 0.8 * u);
    for (let i = n - 1; i >= 0; i--) g.lineTo(cap.xs[i], cap.base[i] + (cap.ground ? cap.h[i] * 0.3 : cap.h[i] > 0.3 * u ? 0.9 * u : 0)); // a drift's near edge curves toward us; a cap bulges a little over its ledge
    g.closePath(); g.shadowColor = 'rgba(236,243,252,0.9)'; g.shadowBlur = 2.5 * u * layer.ratio; g.fill(); g.shadowBlur = 0; g.shadowColor = 'transparent';
  }
}

const KINDS = {
  snow: {
    count: (area, u) => clamp(area / (4200 * u * u), 44, 180),
    init(layer) { layer.caps = null; layer.onLetters = {}; layer.tops = []; layer.topsAt = -9; layer.trickle = 0; },
    birth: (layer, p, first) => fallBirth(layer, p, first, SNOW_OPTS),
    move(layer, p, dt, t) {
      fallMove(layer, p, dt, t, SNOW_OPTS);
      if (!layer.caps) { if (!layer.map && !layer.groundBoxes) return; buildBlankets(layer); }
      // The ground: each flake is bound for one of the drifts lying under it, and adds to it.
      if (p.land === undefined && p.y > layer.h * 0.4) {
        const under = layer.caps.filter(cap => cap.ground && p.x > cap.xs[0] && p.x < cap.xs[cap.xs.length - 1]);
        p.drift = under.length && p.z > 0.35 ? under[rnd(under.length) | 0] : null; p.land = p.drift ? p.drift.base[0] : Infinity;
      }
      if (p.drift && p.y >= p.land - p.drift.h[0]) { addSnow(p.drift, p.x, (0.9 + p.z * 1.1) * layer.u); fallBirth(layer, p, false, SNOW_OPTS); return; }
      if (landOn(layer, p)) fallBirth(layer, p, false, SNOW_OPTS);
    },
    tick(layer) { // the fine snow, too small to see falling, settles everywhere as well
      if (!layer.caps || (layer.trickle += layer.dt * 30) < 1) return;
      const all = [...layer.caps, ...layer.tops];
      for (; layer.trickle >= 1; layer.trickle--) { const cap = all[rnd(all.length) | 0]; if (cap) addSnow(cap, rnd(cap.xs[0], cap.xs[cap.xs.length - 1]), (cap.ground ? 1 : 0.35) * layer.u); }
    },
    paint(layer, g) {
      paintBlankets(layer, g); g.globalAlpha = 1;
      for (const p of layer.parts) stamp(g, SNOW, p.x, p.y, p.r, p.a);
    },
  },
  ash: {
    count: (area, u) => clamp(area / (9000 * u * u), 20, 80),
    birth(layer, p, first) { fallBirth(layer, p, first, ASH_OPTS); p.dark = Math.random() < 0.45; },
    move: (layer, p, dt, t) => fallMove(layer, p, dt, t, ASH_OPTS),
    paint(layer, g) { for (const p of layer.parts) stamp(g, p.dark ? ASH_DARK : ASH, p.x, p.y, p.r, p.a * (0.7 + 0.3 * Math.sin(layer.t * p.fq * 2 + p.ph))); },
  },
  rain: {
    count: (area, u) => clamp(area / (4200 * u * u), 40, 170),
    init(layer) { layer.rings = []; },
    birth(layer, p, first) {
      const { w, h, u, map } = layer;
      p.z = Math.random() ** 1.3 * 0.8 + 0.2; p.x = rnd(-0.2 * w, 1.2 * w); p.y = first ? rnd(-h, h) : -rnd(h * 0.5);
      p.fall = (430 + p.z * 520) * u * rnd(0.9, 1.1); p.a = 0.08 + p.z * 0.2; p.vx = 0;
      // Where this drop ends: a ledge in the picture under it, the ground near the foot, or past the frame.
      p.land = Infinity;
      if (p.z > 0.45) {
        const col = map?.columns[clamp((p.x / w) * map.gw | 0, 0, map.gw - 1)], pick = Math.random();
        if (col?.length && pick < 0.4) p.land = ((col[rnd(col.length) | 0] + 0.5) / map.gh) * h;
        else if (pick < 0.75) p.land = h * rnd(0.8, 0.99);
      }
    },
    move(layer, p, dt, t) {
      const { u } = layer; airAt(layer, p.x, p.y, tmp2);
      p.vx = windAt(layer, t, p.y) * 150 * u * (0.6 + 0.4 * p.z) + tmp2[0] * 0.5;
      p.x += p.vx * dt; p.y += p.fall * dt;
      if (p.y >= p.land) {
        if (p.x > 0 && p.x < layer.w && layer.rings.length < 40) layer.rings.push({ x: p.x, y: p.land, r: 0.5, max: (3 + p.z * 7) * u, a: 0.35 + p.z * 0.3 });
        this.birth(layer, p, false);
      } else if (p.y > layer.h + 30) this.birth(layer, p, false);
    },
    paint(layer, g) {
      g.strokeStyle = 'rgb(214,228,250)'; g.lineCap = 'round';
      for (let band = 0; band < 3; band++) { // far, middle, near: one stroke each
        const lo = 0.2 + band * 0.27, hi = band === 2 ? 2 : lo + 0.27;
        g.globalAlpha = 0.25 + band * 0.15; g.lineWidth = (0.7 + band * 0.4) * layer.u; g.beginPath();
        for (const p of layer.parts) { if (p.z < lo || p.z >= hi) continue; const len = 0.04 + p.z * 0.02; g.moveTo(p.x, p.y); g.lineTo(p.x - p.vx * len, p.y - p.fall * len); }
        g.stroke();
      }
      g.lineWidth = 0.9 * layer.u; // a ring where a drop lands, flattened as on the ground
      for (let i = layer.rings.length - 1; i >= 0; i--) {
        const ring = layer.rings[i]; ring.r += layer.dt * ring.max * 2.6;
        const left = 1 - ring.r / ring.max; if (left <= 0) { layer.rings.splice(i, 1); continue; }
        g.globalAlpha = ring.a * left; g.beginPath(); g.ellipse(ring.x, ring.y, ring.r, ring.r * 0.35, 0, 0, TAU); g.stroke();
      }
    },
  },
  dust: {
    count: (area, u) => clamp(area / (6800 * u * u), 28, 110),
    birth(layer, p, first) { p.x = rnd(layer.w); p.y = rnd(layer.h); p.z = rnd(0.2, 1); p.r = (1.6 + p.z * 2.6) * layer.u; p.life = first ? rnd(9) : 0; p.span = rnd(7, 14); p.ph = rnd(TAU); p.fq = rnd(0.7, 2.2); p.vx = p.vy = 0; },
    move(layer, p, dt, t) {
      const { u } = layer; curl(p.x / (130 * u), p.y / (130 * u), t * 0.35, tmp); airAt(layer, p.x, p.y, tmp2);
      p.vx += (rnd(-1, 1) * 22 * u - p.vx * 1.6) * dt; p.vy += (rnd(-1, 1) * 22 * u - p.vy * 1.6) * dt; // restless, like a mote in a sunbeam
      p.x += (tmp[0] * 9 * u + windAt(layer, t, p.y) * 7 * u + p.vx + tmp2[0]) * dt; p.y += (tmp[1] * 9 * u - 2 * u + p.vy + tmp2[1]) * dt;
      p.life += dt; if (p.life > p.span || p.x < -5 || p.x > layer.w + 5 || p.y < -5 || p.y > layer.h + 5) this.birth(layer, p, false);
    },
    paint(layer, g) {
      for (const p of layer.parts) {
        const fade = Math.min(1, p.life / 1.5, (p.span - p.life) / 1.5), light = lumAt(layer, p.x, p.y); // dust shows where the light is
        stamp(g, MOTE, p.x, p.y, p.r, Math.max(0, fade) * (0.5 + 0.5 * light) * 1.2 * (0.6 + 0.4 * Math.sin(layer.t * p.fq + p.ph)) * (0.5 + 0.5 * p.z));
      }
    },
  },
  fireflies: {
    count: (area, u) => clamp(area / (30000 * u * u), 6, 22),
    birth(layer, p, first) { p.x = rnd(layer.w); p.y = rnd(layer.h * 0.25, layer.h * 0.95); p.r = rnd(1.6, 3) * layer.u; p.ph = rnd(TAU); p.fq = rnd(0.5, 1.1); p.life = first ? rnd(12) : 0; p.span = rnd(10, 20); },
    move(layer, p, dt, t) {
      const { u } = layer; curl(p.x / (90 * u) + p.ph, p.y / (90 * u), t * 0.3, tmp); airAt(layer, p.x, p.y, tmp2);
      p.x += (tmp[0] * 14 * u + tmp2[0]) * dt; p.y += (tmp[1] * 10 * u + tmp2[1]) * dt;
      p.life += dt; if (p.life > p.span || p.x < -9 || p.x > layer.w + 9 || p.y < -9 || p.y > layer.h + 9) this.birth(layer, p, false);
    },
    paint(layer, g) {
      g.globalCompositeOperation = 'lighter';
      for (const p of layer.parts) { // each one glows up and dies down on its own slow beat
        const beat = Math.max(0, Math.sin(layer.t * p.fq + p.ph)) ** 3, fade = Math.max(0, Math.min(1, p.life / 2, (p.span - p.life) / 2));
        stamp(g, FIREFLY, p.x, p.y, p.r * (1.5 + beat * 2.5), fade * (0.08 + beat * 0.75) * (1 - 0.6 * lumAt(layer, p.x, p.y)));
      }
    },
  },
  embers: {
    count: (area, u) => clamp(area / (9000 * u * u), 22, 72),
    birth(layer, p, first) {
      const { w, h, u, fx } = layer;
      if (fx.at) { p.x = fx.at[0] * w + rnd(-1, 1) * 0.05 * w; p.y = fx.at[1] * h + rnd(-1, 1) * 0.03 * h; } else { p.x = rnd(w); p.y = h * rnd(0.8, 1.05); }
      p.rise = rnd(22, 64) * u; p.r = rnd(1.8, 3.6) * u; p.span = rnd(3, 7); p.life = first ? rnd(p.span) : 0; p.ph = rnd(TAU); p.fq = rnd(2, 5); p.wx = 0;
      if (first) p.y -= p.rise * p.life * 0.8;
    },
    move(layer, p, dt, t) {
      const { u } = layer; curl(p.x / (110 * u), p.y / (110 * u), t * 0.6, tmp); airAt(layer, p.x, p.y, tmp2);
      const age = p.life / p.span;
      p.wx += (windAt(layer, t, p.y) * 30 * u - p.wx) * dt;
      p.x += (p.wx + tmp[0] * 30 * u * (0.4 + age) + tmp2[0]) * dt; p.y += (-p.rise * (1 - 0.5 * age) + tmp[1] * 18 * u + tmp2[1]) * dt; // heat lifts it, then lets go
      p.life += dt; if (p.life > p.span || p.y < -10) this.birth(layer, p, false);
    },
    paint(layer, g) {
      g.globalCompositeOperation = 'lighter';
      for (const p of layer.parts) { // cooling: white-yellow, orange, red, gone
        const age = p.life / p.span, glow = Math.min(1, p.life * 3) * (1 - age) ** 0.7 * (0.75 + 0.25 * Math.sin(layer.t * p.fq + p.ph));
        stamp(g, EMBER[Math.min(3, age * 4 | 0)], p.x, p.y, p.r * (1.6 - age * 0.7), glow * 0.85);
      }
    },
  },
  sparks: {
    count: () => 46,
    init(layer) { layer.next = 0.4; },
    birth(layer, p) { p.life = 9; p.span = 1; }, // asleep until a burst wakes it
    tick(layer) { // now and then the source spits a handful
      if (layer.t < layer.next) return;
      layer.next = layer.t + rnd(0.35, 1.9); // a steady spitting, never a long silence
      const { w, h, u, fx } = layer, ox = (fx.at ? fx.at[0] : 0.5) * w, oy = (fx.at ? fx.at[1] : 0.62) * h, lean = rnd(-0.5, 0.5);
      let want = rnd(3, 10) | 0;
      for (const p of layer.parts) {
        if (p.life < p.span) continue; if (want-- <= 0) break;
        const angle = -Math.PI / 2 + lean + rnd(-0.85, 0.85), speed = rnd(70, 250) * u;
        p.x = p.px = ox; p.y = p.py = oy; p.vx = Math.cos(angle) * speed; p.vy = Math.sin(angle) * speed; p.life = 0; p.span = rnd(0.45, 1.25); p.wd = rnd(0.7, 1.5) * u;
      }
    },
    move(layer, p, dt) {
      if (p.life >= p.span) return;
      const { u } = layer; airAt(layer, p.x, p.y, tmp2);
      p.px = p.x; p.py = p.y;
      p.vy += 300 * u * dt; p.vx *= 1 - 1.2 * dt; p.vy *= 1 - 0.6 * dt; // gravity pulls the arc over, the air slows it
      p.x += (p.vx + tmp2[0]) * dt; p.y += (p.vy + tmp2[1]) * dt; p.life += dt;
      const m = layer.map; // a spark that meets a ledge bounces once, weaker
      if (m && p.vy > 0 && !p.hit) { const k = clamp((p.x / layer.w) * m.gw | 0, 0, m.gw - 1) + m.gw * clamp((p.y / layer.h) * m.gh | 0, 0, m.gh - 1); if (m.ledge[k]) { p.vy *= -0.35; p.vx *= 0.6; p.hit = true; } }
      if (p.life >= p.span) p.hit = false;
    },
    paint(layer, g) {
      g.globalCompositeOperation = 'lighter'; g.lineCap = 'round';
      for (const p of layer.parts) {
        if (p.life >= p.span) continue;
        const age = p.life / p.span; g.globalAlpha = (1 - age) ** 1.2 * 0.95; g.lineWidth = p.wd * (1.2 - age * 0.6);
        g.strokeStyle = age < 0.3 ? 'rgb(255,240,190)' : age < 0.65 ? 'rgb(255,178,80)' : 'rgb(255,110,45)';
        const tail = 2.2; g.beginPath(); g.moveTo(p.x, p.y); g.lineTo(p.x - (p.x - p.px) * tail, p.y - (p.y - p.py) * tail); g.stroke();
      }
    },
  },
  fog: {
    count: (area, u, layer) => clamp(Math.round(layer.w / (62 * u)), 7, 13),
    birth(layer, p, first) {
      const { w, h } = layer;
      p.r = rnd(0.2, 0.42) * Math.max(w, h * 0.8); p.y = h * (0.35 + 0.7 * Math.random() ** 0.7); // fog lies low
      p.x = first ? rnd(-0.2 * w, 1.2 * w) : (p.wx >= 0 ? -p.r : w + p.r); p.a = rnd(0.2, 0.36); p.ph = rnd(TAU); p.fq = rnd(0.08, 0.2); p.squash = rnd(0.45, 0.7); p.wx = p.wx || 0;
    },
    move(layer, p, dt, t) {
      const { u } = layer; curl(p.x / (260 * u), p.y / (260 * u) + p.ph, t * 0.25, tmp); airAt(layer, p.x, p.y, tmp2);
      p.wx += (windAt(layer, t, p.y) * 11 * u - p.wx) * dt * 0.5;
      p.x += (p.wx + tmp[0] * 6 * u + tmp2[0] * 0.6) * dt; p.y += (tmp[1] * 3 * u + tmp2[1] * 0.4) * dt;
      if (p.x < -p.r * 1.2 || p.x > layer.w + p.r * 1.2) this.birth(layer, p, false);
    },
    paint(layer, g) {
      for (const p of layer.parts) { g.globalAlpha = p.a * (0.7 + 0.3 * Math.sin(layer.t * p.fq + p.ph)); g.drawImage(FOG, p.x - p.r, p.y - p.r * p.squash, p.r * 2, p.r * 2 * p.squash); }
    },
  },
};

// Frost, as on a window in a hard winter. Three things together: the glass clouds over (a milky
// haze that blurs the picture behind it, thickest at the frame, the middle left clear); fine grains
// of rime gather at the edges; and fern frost grows in from the frame: a curving stem with a dense
// row of side branches down each flank, longest low on the stem and shorter toward the tip, each
// branch feathered with barbs of its own.
function sheet(layer) { const c = document.createElement('canvas'); c.width = Math.round(layer.w * layer.ratio); c.height = Math.round(layer.h * layer.ratio); const g = c.getContext('2d'); g.scale(layer.ratio, layer.ratio); return [c, g]; }
// Frost keeps off the people: clear of every face (with room to spare) and of the core of every figure.
function guarded(layer, x, y) {
  for (const subject of layer.keep || []) {
    if (subject.kind !== 'face' && subject.kind !== 'figure') continue;
    const [x0, y0, x1, y1] = subject.box, wide = x1 - x0, tall = y1 - y0, pad = subject.kind === 'face' ? -0.35 : 0.22;
    const fx = x / layer.w, fy = y / layer.h;
    if (fx > x0 + wide * pad && fx < x1 - wide * pad && fy > y0 + tall * pad && fy < y1 - tall * pad) return true;
  }
  return false;
}
const FERN = [{ speed: 24, width: 2.2, alpha: 0.62, gap: 3.6 }, { speed: 20, width: 1.5, alpha: 0.54, gap: 2.6 }, { speed: 16, width: 1.05, alpha: 0.46, gap: 0 }];
KINDS.frost = {
  count: (area, u) => clamp(area / (40000 * u * u), 5, 14),
  init(layer) {
    [layer.ice, layer.iceG] = sheet(layer); layer.age = 0; layer.grains = 0; layer.want = clamp((layer.w + layer.h) * 2.4 / layer.u, 1000, 4200);
    const { w, h, u } = layer, reach = Math.min(w, h); layer.tips = [];
    const frond = (x, y, angle, length, wait) => !guarded(layer, x + Math.cos(angle) * 12 * u, y + Math.sin(angle) * 12 * u) && layer.tips.push({ x, y, angle, left: length, full: length, gap: 0, gen: 0, side: Math.random() < 0.5 ? 1 : -1, curve: (Math.random() < 0.5 ? -1 : 1) * rnd(0.003, 0.009) / u, wait });
    for (const [x, y] of [[0, 0], [w, 0], [0, h], [w, h]]) frond(x, y, Math.atan2(h / 2 - y, w / 2 - x) + rnd(-0.35, 0.35), reach * rnd(0.17, 0.25), rnd(2));
    const along = (from, to, place, inward) => { for (let at = from + rnd(20, 50) * u; at < to - 20 * u; at += rnd(20, 48) * u) { const big = Math.random() < 0.4; frond(...place(at), inward + rnd(-0.7, 0.7), reach * (big ? rnd(0.1, 0.17) : rnd(0.045, 0.09)), rnd(0.5, 8)); } };
    along(0, w, at => [at, 0], Math.PI / 2); along(0, w, at => [at, h], -Math.PI / 2); along(0, h, at => [0, at], 0); along(0, h, at => [w, at], Math.PI);
    if (layer.glass) { layer.glass.style.transition = 'none'; layer.glass.style.opacity = '0'; void layer.glass.offsetWidth; layer.glass.style.transition = 'opacity 9s ease-out'; layer.glass.style.opacity = '1'; }
  },
  tick(layer) {
    layer.age += layer.dt;
    const g = layer.iceG, { w, h, u } = layer, reach = Math.min(w, h), spread = Math.min(1, 0.3 + layer.age / 10);
    g.strokeStyle = 'rgb(232,243,255)'; g.lineCap = 'round';
    g.shadowColor = 'rgba(225,238,255,0.9)'; g.shadowBlur = 5 * u * layer.ratio; // lit from behind, like a pane
    for (let i = layer.tips.length - 1; i >= 0; i--) {
      const tip = layer.tips[i]; if ((tip.wait -= layer.dt) > 0) continue;
      const kind = FERN[tip.gen], step = Math.min(tip.left, kind.speed * u * layer.dt * rnd(0.6, 1.4));
      tip.angle += tip.curve * step + rnd(-0.02, 0.02);
      const x = tip.x + Math.cos(tip.angle) * step, y = tip.y + Math.sin(tip.angle) * step, grown = 1 - tip.left / tip.full;
      g.globalAlpha = kind.alpha * (1 - 0.45 * grown); g.lineWidth = kind.width * u * (1 - 0.5 * grown);
      g.beginPath(); g.moveTo(tip.x, tip.y); g.lineTo(x, y); g.stroke();
      tip.x = x; tip.y = y; tip.left -= step; tip.gap += step;
      if (kind.gap && tip.gap >= kind.gap * u && layer.tips.length < 4000) {
        tip.gap = 0; tip.side = -tip.side;
        // a stem's branches swell just above its foot and shrink to nothing at the tip; a branch's barbs just shrink
        const length = tip.gen === 0 ? tip.full * 0.46 * (grown < 0.1 ? 0.3 + grown * 7 : (1 - grown) ** 0.85) * rnd(0.75, 1.1) : Math.min(8 * u, tip.left * 0.5) * rnd(0.6, 1.1);
        if (length > 1.6 * u) layer.tips.push({ x, y, angle: tip.angle + tip.side * rnd(0.85, 1.05), left: length, full: length, gap: 0, gen: tip.gen + 1, side: tip.side, curve: -tip.side * rnd(0.004, 0.012) / u, wait: rnd(0.25) });
      }
      if (tip.left <= 0.01 || x < -20 || y < -20 || x > w + 20 || y > h + 20 || guarded(layer, x, y)) layer.tips.splice(i, 1);
    }
    g.shadowBlur = 0; g.shadowColor = 'transparent';
    if (layer.grains >= layer.want) return;
    for (let n = Math.min(layer.want - layer.grains, Math.ceil(layer.want * layer.dt / 9) + 1); n > 0; n--, layer.grains++) {
      // each grain sits a short, random way in from one edge; corners gather more because two edges meet there
      const depth = -Math.log(1 - Math.random() * 0.98) * reach * 0.03 * spread, edge = Math.random() * (w + h) * 2;
      const x = edge < w ? edge : edge < 2 * w ? edge - w : edge < 2 * w + h ? depth : w - depth;
      const y = edge < w ? depth : edge < 2 * w ? h - depth : edge < 2 * w + h ? edge - 2 * w : edge - 2 * w - h;
      const thin = Math.exp(-depth / (reach * 0.05));
      if (depth > 6 * u && guarded(layer, x, y)) continue;
      stamp(g, SNOW, x + rnd(-2, 2) * u, y + rnd(-2, 2) * u, rnd(0.8, 3.2) * u, rnd(0.08, 0.26) * (0.35 + 0.65 * thin));
    }
  },
  birth(layer, p) { const { w, h } = layer, edge = rnd(4) | 0, depth = rnd(0.01, 0.1) * Math.min(w, h); p.x = edge === 0 ? depth : edge === 1 ? w - depth : rnd(w); p.y = edge === 2 ? depth : edge === 3 ? h - depth : rnd(h); p.ph = rnd(TAU); p.fq = rnd(0.3, 0.9); p.r = rnd(1.2, 2.4) * layer.u; },
  move() {},
  paint(layer, g) {
    g.globalAlpha = 0.9; g.drawImage(layer.ice, 0, 0, layer.w, layer.h);
    g.globalCompositeOperation = 'lighter';
    for (const p of layer.parts) stamp(g, SNOW, p.x, p.y, p.r, 0.55 * Math.max(0, Math.sin(layer.t * p.fq + p.ph)) ** 10);
  },
};
// Wet: beads of water gather on the picture, swell, then run down in fits and starts.
KINDS.wet = {
  count: (area, u) => clamp(area / (16000 * u * u), 10, 32),
  init(layer) { [layer.trail, layer.trailG] = sheet(layer); },
  birth(layer, p, first) { const { w, h, u } = layer; p.x = rnd(w); p.y = rnd(-0.03 * h, 0.92 * h); p.r = rnd(0.9, 1.8) * u; p.full = rnd(2.4, 4.2) * u; p.wait = first ? rnd(2, 50) : rnd(18, 60); p.vy = 0; p.run = false; p.life = 0; },
  tick(layer) { const g = layer.trailG; g.globalCompositeOperation = 'destination-out'; g.globalAlpha = Math.min(1, layer.dt * 0.9); g.fillRect(0, 0, layer.w, layer.h); g.globalCompositeOperation = 'source-over'; },
  move(layer, p, dt) {
    const { u } = layer; p.life += dt;
    if (!p.run) { p.r = Math.min(p.full, p.r + dt * 0.12 * u); if ((p.wait -= dt) <= 0) p.run = true; return; }
    if (Math.random() < dt * 1.2) p.goal = Math.random() < 0.35 ? 0 : rnd(25, 150) * u; // it sticks, then lets go
    p.vy += ((p.goal ?? 60 * u) - p.vy) * Math.min(1, dt * 3);
    const x = p.x + rnd(-1, 1) * 10 * u * dt * (p.vy > 5 ? 1 : 0), y = p.y + p.vy * dt, g = layer.trailG;
    g.globalAlpha = 0.1; g.strokeStyle = 'rgb(225,236,248)'; g.lineWidth = p.r * 0.9; g.lineCap = 'round'; g.beginPath(); g.moveTo(p.x, p.y); g.lineTo(x, y); g.stroke();
    p.x = x; p.y = y; p.r -= dt * 0.22 * u * (p.vy > 5 ? 1 : 0);
    if (p.y > layer.h + 6 || p.r < 0.9 * u) this.birth(layer, p, false);
  },
  paint(layer, g) {
    g.globalAlpha = 1; g.drawImage(layer.trail, 0, 0, layer.w, layer.h);
    for (const p of layer.parts) { const show = Math.min(1, p.life / 2); stamp(g, ASH_DARK, p.x, p.y + p.r * 0.35, p.r * 1.5, 0.35 * show); stamp(g, FOG, p.x, p.y, p.r * 1.7, 0.5 * show); stamp(g, SNOW, p.x - p.r * 0.3, p.y - p.r * 0.35, p.r * 0.55, 0.8 * show); }
  },
};

const SHADE = dot('0,0,0', 0.35);
// Dark: shadow that gathers over one thing in the picture (or presses in from the edges) and
// slowly thickens and thins, so what it hides is half seen. The picture's lights still glow through it.
KINDS.dark = {
  under: true,
  count: (area, u, layer) => (layer.fx.at ? 8 : 10) + 26,
  birth(layer, p, first) {
    const { w, h, fx } = layer, reach = Math.min(w, h);
    if (p.wisp === undefined) p.wisp = layer.parts.length >= (fx.at ? 8 : 10);
    if (p.wisp) { // a wisp of dark seeps out of the shadow's heart (or in from the frame) and dissolves
      const side = rnd(4) | 0;
      p.x = fx.at ? fx.at[0] * w + rnd(-1, 1) * 0.08 * reach : side === 0 ? 0 : side === 1 ? w : rnd(w);
      p.y = fx.at ? fx.at[1] * h + rnd(-1, 1) * 0.1 * reach : side === 2 ? 0 : side === 3 ? h : rnd(h);
      const out = fx.at ? rnd(TAU) : Math.atan2(h / 2 - p.y, w / 2 - p.x) + rnd(-0.7, 0.7);
      p.vx = Math.cos(out) * rnd(5, 16) * layer.u; p.vy = Math.sin(out) * rnd(5, 16) * layer.u;
      p.r = rnd(0.05, 0.12) * reach; p.span = rnd(5, 11); p.life = first ? rnd(p.span) : 0; p.a = rnd(0.1, 0.2); p.ph = rnd(TAU);
      return;
    }
    if (fx.at) { p.hx = fx.at[0] * w + rnd(-1, 1) * 0.1 * reach; p.hy = fx.at[1] * h + rnd(-1, 1) * 0.12 * reach; p.r = rnd(0.2, 0.36) * reach; p.a = rnd(0.11, 0.17); }
    else { const side = rnd(4) | 0; p.hx = side === 0 ? 0 : side === 1 ? w : rnd(w); p.hy = side === 2 ? 0 : side === 3 ? h : rnd(h); p.r = rnd(0.32, 0.5) * reach; p.a = rnd(0.12, 0.2); }
    p.x = p.hx; p.y = p.hy; p.ph = rnd(TAU); p.fq = rnd(0.12, 0.3);
  },
  move(layer, p, dt, t) {
    const { u } = layer; airAt(layer, p.x, p.y, tmp2);
    if (p.wisp) {
      curl(p.x / (140 * u) + p.ph, p.y / (140 * u), t * 0.3, tmp);
      p.x += (p.vx + tmp[0] * 14 * u + tmp2[0]) * dt; p.y += (p.vy + tmp[1] * 14 * u + tmp2[1]) * dt; p.life += dt;
      if (p.life > p.span) this.birth(layer, p, false);
      return;
    }
    curl(p.hx / (200 * u) + p.ph, p.hy / (200 * u), t * 0.2, tmp); // the mass shifts about its place like something breathing
    p.x += ((p.hx + tmp[0] * 22 * u - p.x) * 0.6 + tmp2[0] * 0.5) * dt; p.y += ((p.hy + tmp[1] * 22 * u - p.y) * 0.6 + tmp2[1] * 0.5) * dt;
  },
  paint(layer, g) {
    // One slow breath runs through all of it: the dark swells, holds, and eases back, never fully letting go.
    const { w, h } = layer, breath = 0.5 + 0.5 * Math.sin(layer.t * 0.95 + layer.seed), swell = breath * breath * (3 - 2 * breath);
    const band = Math.min(w, h) * (0.3 + 0.16 * swell);
    g.globalAlpha = 0.18 + 0.22 * swell; // the frame closes in
    for (const [x0, y0, x1, y1, rx, ry, rw, rh] of [[0, 0, 0, band, 0, 0, w, band], [0, h, 0, h - band, 0, h - band, w, band], [0, 0, band, 0, 0, 0, band, h], [w, 0, w - band, 0, w - band, 0, band, h]]) {
      const fade = g.createLinearGradient(x0, y0, x1, y1); fade.addColorStop(0, 'rgba(0,0,0,1)'); fade.addColorStop(0.5, 'rgba(0,0,0,.35)'); fade.addColorStop(1, 'rgba(0,0,0,0)'); g.fillStyle = fade; g.fillRect(rx, ry, rw, rh);
    }
    for (const p of layer.parts) {
      if (p.wisp) { const age = p.life / p.span; stamp(g, SHADE, p.x, p.y, p.r * (0.6 + age * 1.3), p.a * Math.sin(Math.PI * age) * (0.6 + 0.4 * swell)); }
      else stamp(g, SHADE, p.x, p.y, p.r * (1 + 0.14 * swell), p.a * (0.3 + 0.8 * swell)); // a pulse: nearly lifted, then heavy, never solid
    }
  },
};

// ---- one loop for every layer on the page; it sleeps when nothing is in view ----
const layers = new Set();
let frame = 0, before = 0;
const inView = new IntersectionObserver(entries => { for (const entry of entries) { const layer = entry.target.fxLayer; if (layer) layer.seen = entry.isIntersecting; } wake(); }, { rootMargin: '40px' });
const sized = new ResizeObserver(entries => { for (const entry of entries) { const layer = entry.target.fxLayer; if (layer) fit(layer); } wake(); });

function fit(layer) {
  const box = layer.canvas.getBoundingClientRect(), w = Math.round(box.width), h = Math.round(box.height);
  if (!w || !h || (w === layer.w && h === layer.h)) return;
  const ratio = Math.min(devicePixelRatio || 1, layer.kind === 'fog' ? 1 : 1.5); // soft things need no more pixels
  layer.w = w; layer.h = h; layer.u = clamp(w / 600, 0.55, 1.8); layer.ratio = ratio;
  layer.canvas.width = Math.round(w * ratio); layer.canvas.height = Math.round(h * ratio);
  const kind = KINDS[layer.kind];
  layer.map = layer.img?.complete && layer.img.naturalWidth ? readPicture(layer.img, w, h) : null;
  if (!kind) return; // a layer with no weather still carries the glow of the picture's lights
  kind.init?.(layer);
  const count = Math.round(kind.count(w * h, layer.u, layer) * layer.thin);
  layer.parts = Array.from({ length: count }, () => { const p = {}; kind.birth(layer, p, true); return p; });
}

function tick(now) {
  frame = 0;
  const dt = Math.min(0.05, (now - before) / 1000 || 0.016); before = now;
  let busy = false;
  for (const layer of layers) {
    if (!layer.canvas.isConnected) { layers.delete(layer); inView.unobserve(layer.canvas); sized.unobserve(layer.canvas); continue; }
    if (!layer.seen) continue;
    busy = true; // a layer in view keeps the loop alive, so a panel revealed later starts at once and never stops
    if (!layer.w) { fit(layer); if (!layer.w) continue; }
    if (layer.panel?.classList.contains('later')) continue;
    if (!layer.map && layer.img?.complete && layer.img.naturalWidth && !layer.tried) { layer.tried = true; layer.map = readPicture(layer.img, layer.w, layer.h); }
    const kind = KINDS[layer.kind], g = layer.g;
    layer.t += dt; layer.dt = dt;
    if (layer.air.energy > 0.02) stepAir(layer.air, dt);
    kind?.tick?.(layer);
    if (kind) for (const p of layer.parts) kind.move(layer, p, dt, layer.t);
    g.setTransform(layer.ratio, 0, 0, layer.ratio, 0, 0); g.globalCompositeOperation = 'source-over'; g.globalAlpha = 1;
    g.clearRect(0, 0, layer.w, layer.h);
    paintShadows(layer, g); g.globalAlpha = 1;
    if (kind?.under) { kind.paint(layer, g); g.globalAlpha = 1; paintLights(layer, g); }
    else { paintLights(layer, g); g.globalAlpha = 1; kind?.paint(layer, g); }
    // A phone that cannot keep up carries fewer particles; it never stutters to keep them all.
    // It thins once or twice at most, and a steady 30 frames a second (a phone saving power) is not slow.
    layer.slow = dt > 0.045 ? layer.slow + 1 : Math.max(0, layer.slow - 0.25);
    if (layer.slow > 45 && layer.thin > 0.5) { layer.parts.length = Math.round(layer.parts.length * 0.7); layer.thin *= 0.7; layer.slow = 0; }
  }
  if (busy) frame = requestAnimationFrame(tick);
}
function wake() { if (!frame && !document.hidden) { before = performance.now(); frame = requestAnimationFrame(tick); } }
document.addEventListener('visibilitychange', wake);

// Put a live layer over a picture: the glow of its lights always, and the weather when the
// effect is one drawn here. Returns false when the kind is one the style sheet draws
// (glare, flicker, flash, shake), so the caller adds that layer too.
export function weather(art, fx, img, keep = null, ground = null) {
  const drawn = CANVAS_KINDS.includes(fx?.kind);
  fx = drawn ? fx : { kind: null, at: null, wind: null };
  const canvas = document.createElement('canvas'); canvas.className = `fx fx-canvas fx-live-${fx.kind || 'lights'}`; canvas.setAttribute('aria-hidden', 'true');
  const layer = { canvas, g: canvas.getContext('2d'), kind: fx.kind, fx, img, art, keep, groundBoxes: ground, panel: art.closest('.panel'), w: 0, h: 0, u: 1, t: rnd(50), dt: 0.016, seed: rnd(TAU), parts: [], air: makeAir(), seen: false, slow: 0, thin: 1, map: null, tried: false };
  if (fx.kind === 'frost') { // the clouded pane itself: it blurs and whitens what is behind it, least in the middle
    layer.glass = document.createElement('i'); layer.glass.className = 'fx fx-glass'; layer.glass.setAttribute('aria-hidden', 'true'); art.append(layer.glass);
  }
  canvas.fxLayer = layer; art.append(canvas);
  layer.panel = layer.panel || art.closest('.panel');
  layers.add(layer); inView.observe(canvas); sized.observe(canvas);
  if (img && !img.complete) img.addEventListener('load', () => { if (layer.w) { layer.map = readPicture(img, layer.w, layer.h); layer.tried = true; } }, { once: true });
  // The reader's pointer stirs the air a little as it crosses the picture.
  const host = art.parentElement || art; let lastX = null, lastY = 0;
  host.addEventListener('pointermove', event => {
    if (!layer.w || event.pointerType === 'touch') return;
    const box = canvas.getBoundingClientRect(), x = event.clientX - box.left, y = event.clientY - box.top;
    if (lastX !== null) push(layer, x, y, x - lastX, y - lastY);
    lastX = x; lastY = y;
  }, { passive: true });
  host.addEventListener('pointerleave', () => { lastX = null; }, { passive: true });
  return drawn;
}
