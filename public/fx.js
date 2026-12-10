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

export const CANVAS_KINDS = ['rain', 'snow', 'fog', 'dust', 'sparks', 'embers', 'ash', 'fireflies'];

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
    // The page shows the picture with object-fit: cover, so cut the same window out of it.
    const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight), sw = w / scale, sh = h / scale;
    g.drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh, 0, 0, gw, gh);
    const px = g.getImageData(0, 0, gw, gh).data, lum = new Float32Array(gw * gh);
    for (let k = 0; k < gw * gh; k++) lum[k] = (0.2126 * px[k * 4] + 0.7152 * px[k * 4 + 1] + 0.0722 * px[k * 4 + 2]) / 255;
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
    return { gw, gh, lum, ledge, columns, pile: new Uint8Array(gw * gh) };
  } catch { return null; } // a picture from elsewhere cannot be read; the weather still falls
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
  p.a = opts.a0 + p.z * opts.a1; p.wx = 0; p.ph = rnd(TAU); p.fq = rnd(0.5, 1.5); p.sway = rnd(4, 13) * layer.u * opts.sway; p.spin = rnd(0.6, 1.4);
}
function fallMove(layer, p, dt, t, opts) {
  const { u } = layer;
  curl(p.x / (150 * u), p.y / (150 * u), t * opts.churn, tmp); airAt(layer, p.x, p.y, tmp2);
  p.wx += (windAt(layer, t, p.y) * opts.wind * u * (0.5 + p.z) - p.wx) * Math.min(1, dt * (0.8 + p.z)); // light things catch up slowly
  p.x += (p.wx + tmp[0] * opts.swirl * u * p.spin + Math.sin(t * p.fq + p.ph) * p.sway + tmp2[0]) * dt;
  p.y += (p.fall + tmp[1] * opts.swirl * 0.5 * u + tmp2[1]) * dt;
  if (p.y > layer.h + 10 || p.x < -0.15 * layer.w || p.x > 1.15 * layer.w) fallBirth(layer, p, false, opts);
}
const SNOW_OPTS = { r0: 0.7, r1: 2.3, v0: 16, v1: 46, a0: 0.3, a1: 0.55, sway: 1, wind: 60, swirl: 16, churn: 0.5 };
const ASH_OPTS = { r0: 0.6, r1: 1.7, v0: 7, v1: 20, a0: 0.3, a1: 0.45, sway: 1.5, wind: 34, swirl: 26, churn: 0.7 };

// Snow that meets a ledge may stay there: a thin line of white that thickens a little, and the oldest flakes melt.
function settle(layer, p) {
  const m = layer.map; if (!m || p.z < 0.5) return false;
  const gx = (p.x / layer.w) * m.gw | 0, gy = (p.y / layer.h) * m.gh | 0; if (gx < 1 || gx >= m.gw - 1 || gy < 2 || gy >= m.gh) return false;
  const k = gx + m.gw * gy;
  if (!m.ledge[k] || Math.random() > 0.4) return false;
  if (!m.pile[k]) return settleAt(layer, k, p);
  // Snow is already lying here: build one cell up, or spill to the side. Never a tall stack.
  const side = Math.random() < 0.5 ? -1 : 1;
  if (m.ledge[k + side] && !m.pile[k + side]) return settleAt(layer, k + side, p);
  return !m.pile[k - m.gw] && Math.random() < 0.3 ? settleAt(layer, k - m.gw, p) : false;
}
function settleAt(layer, k, p) {
  const m = layer.map; if (m.pile[k]) return false;
  m.pile[k] = 1;
  const cw = layer.w / m.gw, ch = layer.h / m.gh;
  layer.settled.push({ k, x: ((k % m.gw) + rnd(0.2, 0.8)) * cw, y: ((k / m.gw | 0) + rnd(0.3, 0.7)) * ch, r: Math.max(cw * 0.5, p.r), a: 0, born: layer.t });
  if (layer.settled.length > layer.cap) { const old = layer.settled.shift(); m.pile[old.k] = 0; }
  return true;
}

const KINDS = {
  snow: {
    count: (area, u) => clamp(area / (5200 * u * u), 36, 150),
    init(layer) { layer.settled = []; layer.cap = 160; },
    birth: (layer, p, first) => fallBirth(layer, p, first, SNOW_OPTS),
    move(layer, p, dt, t) { fallMove(layer, p, dt, t, SNOW_OPTS); if (settle(layer, p)) fallBirth(layer, p, false, SNOW_OPTS); },
    paint(layer, g) {
      for (const s of layer.settled) { s.a = Math.min(0.6, s.a + 0.008); g.globalAlpha = s.a; g.drawImage(SNOW, s.x - s.r * 1.6, s.y - s.r * 0.8, s.r * 3.2, s.r * 1.6); }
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
        g.globalAlpha = 0.2 + band * 0.13; g.lineWidth = (0.7 + band * 0.4) * layer.u; g.beginPath();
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
    count: (area, u) => clamp(area / (8500 * u * u), 22, 90),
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
        stamp(g, MOTE, p.x, p.y, p.r, Math.max(0, fade) * (0.4 + 0.6 * light) * (0.6 + 0.4 * Math.sin(layer.t * p.fq + p.ph)) * (0.5 + 0.5 * p.z));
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
    count: (area, u) => clamp(area / (11000 * u * u), 18, 60),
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
      layer.next = layer.t + rnd(1.6, 5.5);
      const { w, h, u, fx } = layer, ox = (fx.at ? fx.at[0] : 0.5) * w, oy = (fx.at ? fx.at[1] : 0.62) * h, lean = rnd(-0.5, 0.5);
      let want = rnd(5, 14) | 0;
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
      p.x = first ? rnd(-0.2 * w, 1.2 * w) : (p.wx >= 0 ? -p.r : w + p.r); p.a = rnd(0.16, 0.3); p.ph = rnd(TAU); p.fq = rnd(0.08, 0.2); p.squash = rnd(0.45, 0.7); p.wx = p.wx || 0;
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
  layer.map = layer.img?.complete ? readPicture(layer.img, w, h) : null;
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
    if (!layer.seen || !layer.w || layer.panel?.classList.contains('later')) continue;
    busy = true;
    if (!layer.map && layer.img?.complete && !layer.tried) { layer.tried = true; layer.map = readPicture(layer.img, layer.w, layer.h); }
    const kind = KINDS[layer.kind], g = layer.g;
    layer.t += dt; layer.dt = dt;
    if (layer.air.energy > 0.02) stepAir(layer.air, dt);
    kind.tick?.(layer);
    for (const p of layer.parts) kind.move(layer, p, dt, layer.t);
    g.setTransform(layer.ratio, 0, 0, layer.ratio, 0, 0); g.globalCompositeOperation = 'source-over'; g.globalAlpha = 1;
    g.clearRect(0, 0, layer.w, layer.h);
    kind.paint(layer, g);
    // A phone that cannot keep up carries fewer particles; it never stutters to keep them all.
    layer.slow = dt > 0.03 ? layer.slow + 1 : Math.max(0, layer.slow - 0.25);
    if (layer.slow > 45 && layer.parts.length > 12) { layer.parts.length = Math.round(layer.parts.length * 0.7); layer.thin *= 0.7; layer.slow = 0; }
  }
  if (busy) frame = requestAnimationFrame(tick);
}
function wake() { if (!frame && !document.hidden) { before = performance.now(); frame = requestAnimationFrame(tick); } }
document.addEventListener('visibilitychange', wake);

// Put a layer of the given kind over a picture. Returns the canvas, or null when the kind is
// one the style sheet draws (glare, flicker, flash, shake).
export function weather(art, fx, img) {
  if (!CANVAS_KINDS.includes(fx?.kind)) return null;
  const canvas = document.createElement('canvas'); canvas.className = `fx fx-canvas fx-live-${fx.kind}`; canvas.setAttribute('aria-hidden', 'true');
  const layer = { canvas, g: canvas.getContext('2d'), kind: fx.kind, fx, img, art, panel: art.closest('.panel'), w: 0, h: 0, u: 1, t: rnd(50), dt: 0.016, seed: rnd(TAU), parts: [], air: makeAir(), seen: false, slow: 0, thin: 1, map: null, tried: false };
  canvas.fxLayer = layer; art.append(canvas);
  layer.panel = layer.panel || art.closest('.panel');
  layers.add(layer); inView.observe(canvas); sized.observe(canvas);
  if (img && !img.complete) img.addEventListener('load', () => { layer.map = readPicture(img, layer.w, layer.h); layer.tried = true; }, { once: true });
  // The reader's pointer stirs the air a little as it crosses the picture.
  const host = art.parentElement || art; let lastX = null, lastY = 0;
  host.addEventListener('pointermove', event => {
    if (!layer.w || event.pointerType === 'touch') return;
    const box = canvas.getBoundingClientRect(), x = event.clientX - box.left, y = event.clientY - box.top;
    if (lastX !== null) push(layer, x, y, x - lastX, y - lastY);
    lastX = x; lastY = y;
  }, { passive: true });
  host.addEventListener('pointerleave', () => { lastX = null; }, { passive: true });
  return canvas;
}
