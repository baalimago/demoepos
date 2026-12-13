// The world map beside the story (Lorentz 2026-12-13: a map of the world "like we have internally",
// "fog of war", "updated as we're scrolling down... as it's being revealed"). Drawn from
// GET /api/story's `atlas`: only what published pages have shown, each thing stamped with the
// chapter and page that first showed it. The fog lifts over a thing when the reader reaches that
// page, once, gently; nothing loops. A ring marks where the page being read happens.
// Two scales: the region, and a local map of each settlement where scenes happen.

const SVG = 'http://www.w3.org/2000/svg';
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const s = (tag, attrs = {}, text = null) => {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) if (value != null) node.setAttribute(key, String(value));
  if (text != null) node.textContent = text;
  return node;
};
const h = (tag, cls, text) => { const node = document.createElement(tag); if (cls) node.className = cls; if (text != null) node.textContent = text; return node; };

// A small seeded random, so trees and stones stand in the same spot on every draw.
const seeded = key => { let x = 2166136261; for (const c of String(key)) x = Math.imul(x ^ c.charCodeAt(0), 16777619); return () => ((x = Math.imul(x ^ (x >>> 15), 2246822507) ^ Math.imul(x ^ (x >>> 13), 3266489909)) >>> 0) / 4294967296; };
const inside = (x, y) => x >= 0 && x <= 100 && y >= 0 && y <= 100;
const edge = (x, y) => {
  // Where the line from the middle towards (x, y) leaves the map, a little inside.
  const dx = x - 50, dy = y - 50, k = Math.min(dx ? 46 / Math.abs(dx) : Infinity, dy ? 46 / Math.abs(dy) : Infinity);
  return [50 + dx * k, 50 + dy * k];
};
// Catmull-Rom through the points, as cubic Beziers: lanes and streams bend, never kink.
function smooth(points) {
  if (points.length < 3) return `M${points.map(p => p.join(' ')).join(' L')}`;
  let d = `M${points[0][0]} ${points[0][1]}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i - 1] || points[i], p1 = points[i], p2 = points[i + 1], p3 = points[i + 2] || p2;
    d += ` C${(p1[0] + (p2[0] - p0[0]) / 6).toFixed(2)} ${(p1[1] + (p2[1] - p0[1]) / 6).toFixed(2)} ${(p2[0] - (p3[0] - p1[0]) / 6).toFixed(2)} ${(p2[1] - (p3[1] - p1[1]) / 6).toFixed(2)} ${p2[0]} ${p2[1]}`;
  }
  return d;
}

const WASH = { forest: '#a9b78f', scree: '#c3bcae', water: '#a9c3cc', field: '#d9d0a0', pasture: '#c7cf9c', marsh: '#b4c0a2', snow: '#f6f3ea', rock: '#bdb5a5', town: '#dccbb0', yard: '#d8c8ad' };
const LINE = {
  road: { stroke: '#5a4630', width: 1.1, double: true }, lane: { stroke: '#6b5539', width: 0.8 }, path: { stroke: '#6b5539', width: 0.45, dash: '1.4 1' },
  track: { stroke: '#6b5539', width: 0.55, dash: '2.4 1.2' }, river: { stroke: '#5f8fa0', width: 1.6 }, stream: { stroke: '#6f9cac', width: 0.6 },
  ridge: { stroke: '#7d7262', width: 0.5, dash: '0.6 0.8' }, wall: { stroke: '#4a4036', width: 0.9 }, cliff: { stroke: '#4a4036', width: 0.6, ticks: true },
};

// Icons by kind, about 4 units across, centred on 0 0.
function icon(kind) {
  const g = s('g', { class: 'icon' });
  const house = (x = 0, y = 0, k = 1) => s('path', { d: `M${x - 1.6 * k} ${y + 1.3 * k}V${y - 0.3 * k}L${x} ${y - 1.7 * k}L${x + 1.6 * k} ${y - 0.3 * k}V${y + 1.3 * k}Z`, class: 'ink fill' });
  switch (kind) {
    case 'city': g.append(s('circle', { r: 2.6, class: 'ink fill' }), s('circle', { r: 1.2, class: 'ink' })); break;
    case 'town': case 'village': g.append(house(-1.4, 0.6, 0.75), house(1.4, 0.8, 0.7), house(0, -1, 0.8)); break;
    case 'peak': g.append(s('path', { d: 'M-2.6 1.6L0 -2.4L2.6 1.6Z', class: 'ink fill' }), s('path', { d: 'M-0.9 -1L0 -2.4L0.9 -1L0.3 -0.6L-0.3 -1Z', class: 'snowcap' })); break;
    case 'pass': g.append(s('path', { d: 'M-3 1.4L-1.6 -1.4L-0.4 1.4M0.4 1.4L1.6 -1.4L3 1.4', class: 'ink' })); break;
    case 'mine': case 'quarry': case 'cave': g.append(s('path', { d: 'M-1.8 1.2A1.8 1.8 0 0 1 1.8 1.2Z', class: 'ink dark' })); break;
    case 'shrine': case 'tower': g.append(s('path', { d: 'M-0.9 1.6V-0.8L0 -2.2L0.9 -0.8V1.6Z', class: 'ink fill' })); break;
    case 'ruin': g.append(s('path', { d: 'M-1.8 1.2V-0.4M-0.6 1.2V-1.2M0.6 1.2V0M1.8 1.2V-0.6M-2.2 1.2H2.2', class: 'ink' })); break;
    case 'camp': g.append(s('path', { d: 'M-1.8 1.2L0 -1.6L1.8 1.2ZM0 -1.6V1.2', class: 'ink fill' })); break;
    case 'bridge': g.append(s('path', { d: 'M-2 0.8Q0 -1.2 2 0.8M-2 -0.2H2', class: 'ink' })); break;
    case 'ford': g.append(s('path', { d: 'M-2 0H2', class: 'ink', 'stroke-dasharray': '0.6 0.5' })); break;
    case 'spring': case 'well': g.append(s('circle', { r: 1.2, class: 'ink water' })); break;
    case 'gate': g.append(s('path', { d: 'M-1.2 1.4V-1.2M1.2 1.4V-1.2M-1.6 -1.2H1.6', class: 'ink' })); break;
    case 'pen': g.append(s('rect', { x: -1.8, y: -1.3, width: 3.6, height: 2.6, class: 'ink', 'stroke-dasharray': '0.5 0.4' })); break;
    case 'workshop': case 'mill': g.append(house(0, 0, 1), s('path', { d: 'M0.9 -0.8V-2.4H1.5V-0.4', class: 'ink fill' })); break;
    case 'inn': case 'shop': case 'hall': g.append(house(0, 0, kind === 'hall' ? 1.25 : 1), s('path', { d: 'M1.6 -0.3H2.6V0.8H1.9', class: 'ink' })); break;
    case 'house': case 'hut': case 'farm': g.append(house(0, 0, kind === 'hut' ? 0.8 : 1)); break;
    case 'dock': g.append(s('path', { d: 'M-2 0H2M-1.4 0V1.2M0 0V1.2M1.4 0V1.2', class: 'ink' })); break;
    default: g.append(s('path', { d: 'M-1 -1L1 1M1 -1L-1 1', class: 'ink' }));
  }
  return g;
}

function area(item, layer, u) {
  const g = s('g', { class: `area area-${item.kind}`, 'data-id': item.id });
  g.append(s('ellipse', { cx: item.x, cy: item.y, rx: item.rx, ry: item.ry, fill: WASH[item.kind] || WASH.field, class: 'wash', filter: `url(#atlas-rough${u})` }));
  const rand = seeded(item.id), count = Math.min(40, Math.round(item.rx * item.ry / 10));
  for (let i = 0; i < count; i += 1) {
    const a = rand() * Math.PI * 2, r = Math.sqrt(rand()) * 0.85, x = item.x + Math.cos(a) * item.rx * r, y = item.y + Math.sin(a) * item.ry * r;
    if (item.kind === 'forest') g.append(s('path', { d: `M${(x - 0.9).toFixed(2)} ${(y + 0.8).toFixed(2)}L${x.toFixed(2)} ${(y - 1.3).toFixed(2)}L${(x + 0.9).toFixed(2)} ${(y + 0.8).toFixed(2)}Z`, class: 'tree' }));
    else if (item.kind === 'scree' || item.kind === 'rock') g.append(s('circle', { cx: x.toFixed(2), cy: y.toFixed(2), r: (0.18 + rand() * 0.25).toFixed(2), class: 'stone' }));
    else if ((item.kind === 'water') && i < 6) g.append(s('path', { d: `M${(x - 1.2).toFixed(2)} ${y.toFixed(2)}q0.6 -0.5 1.2 0t1.2 0`, class: 'ripple' }));
    else if ((item.kind === 'field' || item.kind === 'pasture' || item.kind === 'marsh') && i < 12) g.append(s('path', { d: `M${(x - 0.8).toFixed(2)} ${y.toFixed(2)}h1.6`, class: 'hatch' }));
  }
  if (item.name) g.append(s('text', { x: item.x, y: item.y + item.ry * 0.15, class: 'area-label' }, item.name));
  layer.append(g);
}

function line(item, layer, u) {
  const style = LINE[item.kind] || LINE.path;
  const g = s('g', { class: `line line-${item.kind}`, 'data-id': item.id });
  const d = smooth(item.points);
  if (style.double) g.append(s('path', { d, stroke: style.stroke, 'stroke-width': style.width, class: 'stroke' }), s('path', { d, stroke: '#efe6cf', 'stroke-width': style.width * 0.45, class: 'stroke' }));
  else g.append(s('path', { d, stroke: style.stroke, 'stroke-width': style.width, 'stroke-dasharray': style.dash || null, class: 'stroke', filter: `url(#atlas-rough${u})` }));
  if (style.ticks) g.append(s('path', { d, stroke: style.stroke, 'stroke-width': 1.4, 'stroke-dasharray': '0.25 1.1', class: 'stroke' }));
  layer.append(g);
}

// A nice round length for the scale bar, about a quarter of the map.
function scaleBar(km) {
  const want = km * 0.25, step = 10 ** Math.floor(Math.log10(want)), nice = [1, 2, 5, 10].map(k => k * step).reverse().find(k => k <= want) || step;
  return { units: nice / km * 100, label: nice >= 1 ? `${nice} km` : `${Math.round(nice * 1000)} m` };
}

let drawCount = 0;
const before = (item, at) => item.n < at.n || (item.n === at.n && item.page <= at.page);

// Draws one map of the atlas, as it stands for a reader at chapter at.n, page at.page.
// seen: ids drawn before (for the one-time fade of what is new). Returns the svg.
export function drawMap(atlas, mapId, at, { here = null, who = [], seen = null, focus = null, onPick = null } = {}) {
  const map = atlas.maps.find(item => item.id === mapId) || atlas.maps[0];
  const shown = list => list.filter(item => item.map === map.id && before(item, at));
  const places = shown(atlas.places), lines = shown(atlas.lines), areas = shown(atlas.areas);
  const fresh = id => (seen && !seen.has(id) && !calm ? ' fresh' : '');
  const u = `-${(drawCount += 1)}`; // ids are per drawing: two maps on one page must not share a mask
  const svg = s('svg', { viewBox: '-4 -4 108 108', class: 'atlas-svg', role: 'img', 'aria-label': `Map: ${map.id === 'region' ? 'the region' : map.name}` });
  const defs = s('defs');
  defs.innerHTML = `
    <filter id="atlas-rough${u}" x="-5%" y="-5%" width="110%" height="110%"><feTurbulence type="fractalNoise" baseFrequency="0.35" numOctaves="2" seed="3"/><feDisplacementMap in="SourceGraphic" scale="0.9"/></filter>
    <filter id="atlas-paper${u}"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="3" seed="7" result="n"/><feColorMatrix in="n" type="matrix" values="0 0 0 0 0.45  0 0 0 0 0.38  0 0 0 0 0.28  0 0 0 0.09 0"/><feComposite in2="SourceGraphic" operator="in"/></filter>
    <filter id="atlas-soft${u}" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="2.6"/></filter>
    <filter id="atlas-cloud${u}" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency="0.06" numOctaves="3" seed="11"/><feColorMatrix type="matrix" values="0 0 0 0 0.93  0 0 0 0 0.91  0 0 0 0 0.86  0 0 0 0.9 0.15"/></filter>
    <clipPath id="atlas-clip${u}"><rect x="0" y="0" width="100" height="100"/></clipPath>`;
  // The fog: a cloud layer over everything, with soft holes over what the pages have shown.
  const mask = s('mask', { id: `atlas-fog${u}`, maskUnits: 'userSpaceOnUse', x: -4, y: -4, width: 108, height: 108 });
  mask.append(s('rect', { x: -4, y: -4, width: 108, height: 108, fill: 'white' }));
  const holes = s('g', { filter: `url(#atlas-soft${u})` });
  const hole = (node, id) => { node.setAttribute('class', `hole${fresh(id)}`); holes.append(node); };
  const radius = map.id === 'region' ? 13 : 11;
  for (const place of places) { const [x, y] = inside(place.x, place.y) ? [place.x, place.y] : edge(place.x, place.y); hole(s('circle', { cx: x, cy: y, r: inside(place.x, place.y) ? radius : 6, fill: 'black', style: `transform-origin:${x}px ${y}px` }), place.id); }
  for (const item of lines) hole(s('path', { d: smooth(item.points), stroke: 'black', 'stroke-width': 10, fill: 'none', 'stroke-linecap': 'round' }), item.id);
  for (const item of areas) hole(s('ellipse', { cx: item.x, cy: item.y, rx: item.rx + 4, ry: item.ry + 4, fill: 'black', style: `transform-origin:${item.x}px ${item.y}px` }), item.id);
  mask.append(holes);
  defs.append(mask);
  svg.append(defs);
  svg.append(s('rect', { x: -4, y: -4, width: 108, height: 108, class: 'paper' }), s('rect', { x: -4, y: -4, width: 108, height: 108, filter: `url(#atlas-paper${u})`, fill: '#000' }));

  const land = s('g', { 'clip-path': `url(#atlas-clip${u})` });
  const areaLayer = s('g'), lineLayer = s('g'), placeLayer = s('g');
  for (const item of areas) area(item, areaLayer, u);
  for (const item of lines) line(item, lineLayer, u);
  for (const [layer, list] of [[areaLayer, areas], [lineLayer, lines]]) for (const node of layer.children) if (fresh(node.dataset.id)) node.classList.add('fresh');
  land.append(areaLayer, lineLayer);
  svg.append(land);

  for (const place of places) {
    const off = !inside(place.x, place.y);
    const [x, y] = off ? edge(place.x, place.y) : [place.x, place.y];
    const g = s('g', { class: `place place-${place.kind}${off ? ' off' : ''}${place.id === here ? ' here' : ''}${place.id === focus ? ' focus' : ''}${fresh(place.id)}`, transform: `translate(${x.toFixed(2)} ${y.toFixed(2)})`, 'data-id': place.id, tabindex: 0 });
    if (off) {
      const angle = Math.atan2(place.y - 50, place.x - 50) * 180 / Math.PI;
      g.append(s('path', { d: 'M-1.6 -1.3L1.8 0L-1.6 1.3Z', class: 'ink fill', transform: `rotate(${angle.toFixed(1)})` }));
    } else g.append(icon(place.kind));
    const route = off && atlas.lines.find(item => item.map === map.id && item.time && before(item, at) && item.points.some(point => Math.hypot(point[0] - place.x, point[1] - place.y) < 1));
    const label = `${place.name}${route ? ` · ${route.time}` : ''}`;
    const right = x < 66;
    g.append(s('text', { x: off ? (right ? 2.8 : -2.8) : right ? 3.2 : -3.2, y: off && y > 90 ? -2.4 : 1.1, 'text-anchor': right ? 'start' : 'end', class: `label${['city', 'town', 'village'].includes(place.kind) ? ' settlement' : ''}` }, label));
    if (onPick) { g.addEventListener('click', () => onPick(place)); g.addEventListener('keydown', event => { if (event.key === 'Enter') onPick(place); }); }
    placeLayer.append(g);
  }
  // Where the page being read happens: an ink ring, moved there once.
  const spot = places.find(place => place.id === here);
  if (spot && inside(spot.x, spot.y)) {
    placeLayer.append(s('circle', { cx: spot.x, cy: spot.y, r: 4.2, class: 'here-ring' }));
    // Who is there on this page: a small token each, in an arc above the ring.
    who.slice(0, 4).forEach((name, index) => {
      const angle = (-90 + (index - (Math.min(who.length, 4) - 1) / 2) * 34) * Math.PI / 180;
      const x = spot.x + Math.cos(angle) * 6.4, y = spot.y + Math.sin(angle) * 6.4;
      const token = s('g', { class: 'who', transform: `translate(${x.toFixed(2)} ${y.toFixed(2)})` });
      token.append(s('circle', { r: 1.9 }), s('text', { y: 0.75, 'text-anchor': 'middle' }, name.trim()[0] || '?'), s('title', {}, name));
      placeLayer.append(token);
    });
  }
  // The fog goes over the land, under the names: whatever has a name here has been shown.
  const fog = s('g', { mask: `url(#atlas-fog${u})`, class: 'fog' });
  fog.append(s('rect', { x: -4, y: -4, width: 108, height: 108, fill: '#b3ad9f' }), s('rect', { x: -4, y: -4, width: 108, height: 108, filter: `url(#atlas-cloud${u})` }));
  svg.append(fog, placeLayer);

  // Frame, compass, scale.
  svg.append(s('rect', { x: 0, y: 0, width: 100, height: 100, class: 'frame-line' }));
  const rose = s('g', { transform: 'translate(94 8)', class: 'rose' });
  rose.append(s('path', { d: 'M0 -4L1.2 0L0 4L-1.2 0Z', class: 'ink' }), s('path', { d: 'M0 -4L1.2 0H-1.2Z', class: 'ink fill' }), s('text', { x: 0, y: -5, 'text-anchor': 'middle', class: 'rose-n' }, 'N'));
  svg.append(rose);
  const bar = scaleBar(map.km);
  const scale = s('g', { transform: 'translate(4 95)', class: 'scale' });
  scale.append(s('path', { d: `M0 0H${bar.units.toFixed(2)}M0 -1V1M${bar.units.toFixed(2)} -1V1`, class: 'ink' }), s('text', { x: bar.units + 1.5, y: 1, class: 'scale-label' }, bar.label));
  svg.append(scale);
  return svg;
}

// ---- in the reader -----------------------------------------------------------------------
// Where the reader has got to: the furthest page they have reached, kept per story, so the map
// never shows a place before its page and never hides one they have read.
const placeKey = key => `atlas:${key}`;
const readAt = key => { try { const at = JSON.parse(localStorage.getItem(placeKey(key))); return at && Number.isInteger(at.n) ? at : null; } catch { return null; } };
const later = (a, b) => !b || a.n > b.n || (a.n === b.n && a.page > b.page);

export function makeAtlas({ getView, getShown }) {
  let atlasSig = '', atlas = null, key = null, at = null, here = null, who = [], mapId = null, picked = null, seen = new Set(), focus = null, newSince = false;
  const button = document.getElementById('map-button'), sheet = document.getElementById('map-sheet'), aside = document.getElementById('map-aside');
  const boxes = [aside.querySelector('.atlas-box'), sheet.querySelector('.atlas-box')];
  const wide = matchMedia('(min-width: 1440px)');
  const notice = aside.querySelector('.atlas-notice'), toast = document.getElementById('map-toast');

  function maps() { return atlas ? atlas.maps.filter(map => map.id === 'region' || atlas.places.some(place => place.id === map.id && before(place, at))) .filter(map => atlas.places.some(place => place.map === map.id && before(place, at))) : []; }
  let drawn = '';
  function draw(force = false) {
    const visible = Boolean(atlas && at && maps().length);
    const state = JSON.stringify([visible, at, here, who, picked, focus, mapId, sheet.open, wide.matches, document.body.classList.contains('reading'), atlas?.places.length, atlas?.lines.length, atlas?.areas.length]);
    if (!force && state === drawn) return;
    drawn = state;
    button.hidden = !visible;
    aside.hidden = !visible || !wide.matches || !document.body.classList.contains('reading');
    if (!visible) return;
    const choices = maps();
    const herePlace = atlas.places.find(place => place.id === here);
    const auto = herePlace ? (choices.some(map => map.id === herePlace.map) ? herePlace.map : null) : null;
    mapId = picked && choices.some(map => map.id === picked) ? picked : auto || (choices.some(map => map.id === mapId) ? mapId : choices.at(-1).id);
    let shownSomewhere = false;
    for (const box of boxes) {
      if (box.closest('dialog') === sheet ? !sheet.open : aside.hidden) continue;
      shownSomewhere = true;
      const svg = drawMap(atlas, mapId, at, { here, who, seen, focus, onPick: place => { focus = place.id; draw(); } });
      const tabs = h('div', 'atlas-tabs');
      for (const map of choices) {
        const tab = h('button', map.id === mapId ? 'on' : '', map.id === 'region' ? 'The region' : atlas.places.find(place => place.id === map.id)?.name || map.name);
        tab.type = 'button';
        tab.onclick = () => { picked = map.id; focus = null; draw(); };
        tabs.append(tab);
      }
      const caption = h('p', 'atlas-note');
      const focused = atlas.places.find(place => place.id === focus && before(place, at));
      caption.textContent = focused ? `${focused.name}${focused.note ? `: ${focused.note}` : ''}` : whereNow();
      box.replaceChildren(svg, ...(choices.length > 1 ? [tabs] : []), caption);
    }
    // Everything drawn now is old news on the next draw; what nobody saw drawn stays news.
    if (shownSomewhere) for (const list of [atlas.places, atlas.lines, atlas.areas]) for (const item of list) if (before(item, at)) seen.add(item.id);
  }

  // Called after every redraw of the page and on scroll: which page is the reader on?
  function tick() {
    const view = getView();
    const next = view?.atlas || null;
    if (!next) { atlas = null; draw(); return; }
    const story = view.story?.key;
    if (story !== key) { key = story; at = readAt(key); seen = new Set(); first = true; }
    const sig = JSON.stringify(next);
    if (sig !== atlasSig) { atlas = next; atlasSig = sig; drawn = ''; }
    const shown = getShown();
    const pages = [...document.querySelectorAll('#chapter .panel.page')];
    let page = -1, current = null;
    pages.forEach((node, index) => {
      if (node.classList.contains('later')) return;
      const box = node.getBoundingClientRect();
      if (box.top < innerHeight * 0.75 && box.bottom > 0) { page = Math.max(page, index); }
      if (box.top < innerHeight * 0.5) current = index;
    });
    const now = pages.find(node => node.classList.contains('now'));
    if (now) current = pages.indexOf(now);
    if (current != null) page = Math.max(page, current); // the page being read has been reached
    // On first sight of the story the fog over what was already read is not lifted again.
    if (first) { if (at) for (const list of [atlas.places, atlas.lines, atlas.areas]) for (const item of list) if (before(item, at)) seen.add(item.id); first = false; }
    if (page >= 0) {
      const reached = { n: shown, page };
      if (later(reached, at)) { const was = at; at = reached; try { localStorage.setItem(placeKey(key), JSON.stringify(at)); } catch {} if (was && hasNew(was, at)) flag(); }
    }
    const chapter = view.chapters?.find(item => item.n === shown);
    const panel = chapter?.panels?.[current ?? 0];
    const nextHere = panel?.at || null, nextWho = panel?.at ? panel.who || [] : who;
    if (nextHere && (nextHere !== here || nextWho.join() !== who.join())) {
      const moved = here !== null;
      here = nextHere; who = nextWho; picked = null; focus = null;
      if (moved) tell();
    }
    draw();
  }
  let first = true;
  // "Nol and Sera, at Mera's Salt-House": where the page being read happens, in words.
  function whereNow() {
    const place = atlas?.places.find(item => item.id === here);
    if (!place) return '';
    const names = who.map(name => name.split(/\s+/)[0]);
    return names.length ? `${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]}, at ${place.name}` : `At ${place.name}`;
  }
  // The place changed under the reader: say so in the small notice (beside the page while the
  // map is folded during scrolling; at the bottom of a phone screen, for a few seconds).
  let toastTimer = 0;
  function tell() {
    const words = whereNow();
    notice.textContent = words;
    if (!words || !aside.hidden || sheet.open) return;
    toast.textContent = words;
    toast.hidden = false;
    toast.classList.remove('gone');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.classList.add('gone'); toastTimer = setTimeout(() => { toast.hidden = true; }, 600); }, 3200);
  }
  // While the page is moving the map folds to that notice, and opens again once it rests.
  let restTimer = 0;
  function moving() {
    if (aside.hidden) return;
    notice.textContent = whereNow();
    aside.classList.add('compact');
    clearTimeout(restTimer);
    restTimer = setTimeout(() => aside.classList.remove('compact'), 900);
  }
  const hasNew = (was, now) => atlas && [...atlas.places, ...atlas.lines, ...atlas.areas].some(item => !before(item, was) && before(item, now));
  function flag() { if (sheet.open || !aside.hidden) return; newSince = true; button.classList.add('new'); button.setAttribute('aria-label', 'Map: something new on it'); }

  button.onclick = () => { toast.hidden = true; newSince = false; button.classList.remove('new'); button.setAttribute('aria-label', 'Map'); sheet.showModal(); draw(true); };
  sheet.addEventListener('close', () => { focus = null; draw(); });
  wide.addEventListener('change', draw);
  let queued = false;
  addEventListener('scroll', () => { moving(); if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; tick(); }); }, { passive: true });
  document.addEventListener('reader:step', () => tick());
  toast.onclick = () => button.onclick();
  aside.addEventListener('click', event => { if (event.target === notice) aside.classList.remove('compact'); });
  return { tick, open: id => { focus = id; picked = atlas?.places.find(place => place.id === id)?.map || null; if (aside.hidden) sheet.showModal(); draw(true); } };
}
