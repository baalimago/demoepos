// The level: a floor plan of the place a chapter happens in, kept the way a game master keeps a
// battle map. Rooms and outdoor areas are rectangles on a small grid, with north up; doors,
// windows and other ways through sit on the walls between them; fixed things stand in them.
// Each panel of a chapter then has a staging: where the camera stands and looks, and where
// everyone and everything that matters is. The writer gets the plan and must move people
// through its doors; code checks the moves; and the painter is told, worked out from the
// plan, who is in the foreground, who is behind, which way each one faces and which door is
// on the far wall. Nothing in this file is shown to readers.

export const GRID = { w: 12, h: 8 };
export const DIRS = { n: [0, -1], ne: [1, -1], e: [1, 0], se: [1, 1], s: [0, 1], sw: [-1, 1], w: [-1, 0], nw: [-1, -1] };
const DIR_WORDS = { n: 'north', ne: 'north-east', e: 'east', se: 'south-east', s: 'south', sw: 'south-west', w: 'west', nw: 'north-west', centre: 'the middle' };
export const SPOTS = ['centre', ...Object.keys(DIRS)];
const KINDS = ['door', 'opening', 'window', 'stairs', 'gate', 'hatch', 'path'];
export const GONE = 'gone';

const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
export const slug = value => String(value ?? '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
function dirOf(value, fallback = null) {
  const key = String(value ?? '').toLowerCase().replace(/[^a-z]/g, '');
  if (DIRS[key]) return key;
  const long = { north: 'n', northeast: 'ne', east: 'e', southeast: 'se', south: 's', southwest: 'sw', west: 'w', northwest: 'nw' }[key];
  return long || fallback;
}
export const cleanSpot = value => (/^(centre|center|middle|c)$/i.test(String(value ?? '').trim()) ? 'centre' : dirOf(value, 'centre'));
const int = (value, fallback) => (Number.isFinite(Number(value)) ? Math.round(Number(value)) : fallback);
const lastWord = name => String(name).toLowerCase().replace(/^(the|a|an)\s+/, '').trim().split(/\s+/).at(-1) || '';
// "Marisol" and "Marisol Vega" are one person, and so are "the patrons" and "the diner patrons".
const article = /^(the|a|an)\s+/;
const same = (a, b) => {
  const x = String(a).toLowerCase().trim(), y = String(b).toLowerCase().trim();
  return x === y || lastWord(x) === lastWord(y) || (!article.test(x) && !article.test(y) && x.split(/\s+/)[0] === y.split(/\s+/)[0]);
};

// ---- geometry ------------------------------------------------------------------------------

// The stretch of wall two areas share, or null when they do not touch along a side.
function shared(a, b) {
  const y1 = Math.max(a.y, b.y), y2 = Math.min(a.y + a.h, b.y + b.h);
  const x1 = Math.max(a.x, b.x), x2 = Math.min(a.x + a.w, b.x + b.w);
  if (y2 > y1 && (a.x + a.w === b.x || b.x + b.w === a.x)) { const x = a.x + a.w === b.x ? b.x : a.x; return { x1: x, y1, x2: x, y2, side: a.x + a.w === b.x ? 'e' : 'w' }; }
  if (x2 > x1 && (a.y + a.h === b.y || b.y + b.h === a.y)) { const y = a.y + a.h === b.y ? b.y : a.y; return { x1, y1: y, x2, y2: y, side: a.y + a.h === b.y ? 's' : 'n' }; }
  return null;
}
const wall = (a, side) => ({ n: { x1: a.x, y1: a.y, x2: a.x + a.w, y2: a.y }, s: { x1: a.x, y1: a.y + a.h, x2: a.x + a.w, y2: a.y + a.h }, w: { x1: a.x, y1: a.y, x2: a.x, y2: a.y + a.h }, e: { x1: a.x + a.w, y1: a.y, x2: a.x + a.w, y2: a.y + a.h } }[side]);
const areaOf = (level, id) => level.areas.find(area => area.id === id) || null;

// The camera side of an area. Like a stage set, every area is always seen from the same side:
// the camera looks one way (north, east, south or west) and may turn half a step to either
// side, never round. So a door on the left of the picture is on the left in every picture of
// that room, and the room never comes out mirrored. The designer chooses the side; without a
// choice it is the one that leaves the fewest doors behind the camera.
const wallWords = { n: 'north', s: 'south', e: 'east', w: 'west' };
const OPPOSITE = { n: 's', s: 'n', e: 'w', w: 'e' };
const RIGHT_OF = { n: 'e', e: 's', s: 'w', w: 'n' }; // looking north, the east wall is on the right
export function viewSide(level, areaId) {
  const area = areaOf(level, areaId);
  if (!area) return 'n';
  if (area.view) return area.view;
  const behind = side => level.exits.filter(exit => (exit.a === area.id && exit.side === OPPOSITE[side]) || (exit.b === area.id && exit.side === side)).length;
  return ['n', 'w', 'e', 's'].reduce((best, side) => (behind(side) < behind(best) ? side : best), 'n');
}
// A place too shallow to stand back in (an alley 2 m deep) may also be seen along its length,
// in one direction: looking across it, the camera faces a wall at arm's length, and people
// walking down it can only be framed from the end (chapter 4 of "Gnome Alone on Ice").
const MIN_DEPTH = 4;
export function viewSides(level, areaId) {
  const area = areaOf(level, areaId), main = viewSide(level, areaId);
  if (!area) return [main];
  const deep = side => (side === 'n' || side === 's' ? area.h : area.w) * level.cell;
  if (deep(main) >= MIN_DEPTH) return [main];
  const along = (main === 'n' || main === 's' ? ['e', 'w'] : ['n', 's']).filter(side => deep(side) >= MIN_DEPTH);
  if (!along.length) return [main];
  const behind = side => level.exits.filter(exit => (exit.a === area.id && exit.side === OPPOSITE[side]) || (exit.b === area.id && exit.side === side)).length;
  return [main, along.reduce((best, side) => (behind(side) < behind(best) ? side : best), along[0])];
}
export const facingsFor = view => Object.keys(DIRS).filter(dir => { const [x, y] = DIRS[dir], [vx, vy] = DIRS[view]; return (x * vx + y * vy) / Math.hypot(x, y) > 0.6; });

// A point on the grid for "this area, this part of it".
export function pointOf(level, areaId, spot = 'centre') {
  const area = areaOf(level, areaId);
  if (!area) return null;
  const [dx, dy] = DIRS[spot] || [0, 0];
  return { x: area.x + area.w / 2 + dx * Math.max(0, area.w / 2 - 0.6), y: area.y + area.h / 2 + dy * Math.max(0, area.h / 2 - 0.6) };
}

// Which areas can be walked between: through a passable exit, or across open ground.
function links(level) {
  const map = new Map(level.areas.map(area => [area.id, new Set()]));
  for (const exit of level.exits) if (exit.passable && exit.b) { map.get(exit.a)?.add(exit.b); map.get(exit.b)?.add(exit.a); }
  for (const a of level.areas) for (const b of level.areas) if (a !== b && a.kind === 'outside' && b.kind === 'outside' && shared(a, b)) map.get(a.id).add(b.id);
  return map;
}
// How many doorways lie between two areas (0 = the same area, Infinity = no way).
export function hops(level, from, to) {
  if (from === to) return 0;
  const map = links(level), seen = new Set([from]);
  let edge = [from], steps = 0;
  while (edge.length) {
    steps += 1;
    const next = [];
    for (const id of edge) for (const other of map.get(id) || []) { if (other === to) return steps; if (!seen.has(other)) { seen.add(other); next.push(other); } }
    edge = next;
  }
  return Infinity;
}
// "Beyond the alley opening" names the way out of the camera's area, which it may well look through (chapter 6, panel 2).
const WAY_OUT = '(?!\\s+(opening|mouth|entrance|exit|gap|door|doorway|gate|end)\\b)';
const GENERIC = new Set(['north', 'south', 'east', 'west', 'side', 'front', 'back', 'rear', 'area', 'outside', 'ground', 'place', 'part', 'corner', 'main', 'snowy', 'street', 'road']);
const FACE_WORDS = /\b(smil|grin|wav|wink|winc|frown|scowl|laugh|cry|cries|tears|shout|yell(?!ow)|says|speaks|talks|whisper|glare|stares? at|eyes? wide|wide-eyed|expression)/i;

// What bounds an outdoor area on each side the plan does not fill: "brick storefronts", "a chain-link
// fence", "open". A street with nothing said about its sides left the painter to invent buildings
// anywhere (chapter 5).
function edgesOf(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const edges = {};
  for (const [key, value] of Object.entries(raw)) { const side = dirOf(key); if (side && side.length === 1 && text(value, 40)) edges[side] = text(value, 40); }
  return Object.keys(edges).length ? { edges } : {};
}

// ---- the plan ------------------------------------------------------------------------------

// Reads a plan a model (or the director) wrote. Returns { level, problems }: the level is
// always well-formed; the problems say what has to be fixed before it can be used.
export function cleanLevel(raw, id = '') {
  const problems = [];
  const level = { id: slug(id || raw?.id || raw?.name) || 'place', name: text(raw?.name, 60) || 'The place', summary: text(raw?.summary, 240), cell: Math.min(100, Math.max(1, Number(raw?.cell) || 2)), areas: [], exits: [], things: [], marks: [] };
  for (const item of (Array.isArray(raw?.areas) ? raw.areas : []).slice(0, 10)) {
    const key = slug(item?.id || item?.name);
    if (!key || level.areas.some(area => area.id === key)) { problems.push(`an area has no id of its own (${text(item?.name, 40) || 'unnamed'})`); continue; }
    const x = int(item?.x, NaN), y = int(item?.y, NaN), w = int(item?.w, NaN), h = int(item?.h, NaN);
    if ([x, y, w, h].some(Number.isNaN) || w < 1 || h < 1 || x < 0 || y < 0 || x + w > GRID.w || y + h > GRID.h) { problems.push(`area "${key}" needs whole numbers x, y, w, h that fit the grid (x + w at most ${GRID.w}, y + h at most ${GRID.h})`); continue; }
    level.areas.push({ id: key, name: text(item?.name, 50) || key, kind: /out|open|street|yard|field/i.test(String(item?.kind)) ? 'outside' : 'room', x, y, w, h, look: text(item?.look, 220), ...(wallWords[dirOf(item?.view)] ? { view: dirOf(item.view) } : {}), ...edgesOf(item?.edges) });
  }
  if (!level.areas.length) problems.push('"areas" is empty');
  for (let i = 0; i < level.areas.length; i += 1) for (let j = i + 1; j < level.areas.length; j += 1) {
    const a = level.areas[i], b = level.areas[j];
    if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) problems.push(`areas "${a.id}" and "${b.id}" overlap; every square belongs to one area`);
  }
  const ids = new Set();
  for (const item of (Array.isArray(raw?.exits) ? raw.exits : []).slice(0, 16)) {
    let key = slug(item?.id || item?.name);
    if (!key) continue;
    while (ids.has(key)) key = `${key.slice(0, 27)}-2`;
    const a = areaOf(level, slug(item?.a)), b = item?.b ? areaOf(level, slug(item.b)) : null;
    if (!a) { problems.push(`exit "${key}": "a" must be the id of an area`); continue; }
    if (item?.b && !b) { problems.push(`exit "${key}": "b" must be the id of an area, or null when it leads off the plan`); continue; }
    if (b && a === b) continue;
    const kind = KINDS.includes(String(item?.kind).toLowerCase().trim()) ? String(item.kind).toLowerCase().trim() : 'door';
    let edge, side;
    if (b) {
      edge = shared(a, b);
      if (!edge) { problems.push(`exit "${key}" joins "${a.id}" and "${b.id}", which do not share a wall on the grid; move one of them so they touch`); continue; }
      side = edge.side;
    } else {
      side = dirOf(item?.side);
      if (!side || side.length > 1) side = ['n', 's', 'w', 'e'].find(s => (s === 'n' && a.y === 0) || (s === 's' && a.y + a.h === GRID.h) || (s === 'w' && a.x === 0) || (s === 'e' && a.x + a.w === GRID.w)) || 'n';
      edge = wall(a, side);
    }
    ids.add(key);
    level.exits.push({ id: key, name: text(item?.name, 50) || key, kind, a: a.id, b: b?.id || null, side, to: b ? '' : text(item?.to, 80), look: text(item?.look, 160), passable: kind === 'window' ? item?.passable === true : item?.passable !== false, ...(!b && slug(item?.leads) ? { leads: slug(item.leads) } : {}), edge });
  }
  // Several ways through the same wall are spread along it.
  const groups = new Map();
  for (const exit of level.exits) { const key = exit.b ? `${exit.edge.x1},${exit.edge.y1},${exit.edge.x2},${exit.edge.y2}` : `${exit.a}|${exit.side}`; groups.set(key, [...(groups.get(key) || []), exit]); }
  for (const group of groups.values()) group.forEach((exit, index) => {
    const t = (index + 1) / (group.length + 1), { edge } = exit;
    exit.at = { x: Math.round((edge.x1 + (edge.x2 - edge.x1) * t) * 10) / 10, y: Math.round((edge.y1 + (edge.y2 - edge.y1) * t) * 10) / 10 };
    delete exit.edge;
  });
  for (const item of (Array.isArray(raw?.things) ? raw.things : []).slice(0, 14)) {
    const area = areaOf(level, slug(item?.area)), name = text(item?.name, 50);
    if (area && name) level.things.push({ name, area: area.id, spot: cleanSpot(item?.spot), note: text(item?.note, 120) });
  }
  level.marks = (Array.isArray(raw?.marks) ? raw.marks : []).map(item => ({ ...cleanChanges([item], level)[0], n: int(item?.n, 0) })).filter(mark => mark.what).slice(-12);
  if (raw?.madeIn != null) level.madeIn = int(raw.madeIn, 0);
  if (level.areas.length > 1) {
    const cut = level.areas.filter(area => hops(level, level.areas[0].id, area.id) === Infinity);
    if (cut.length) problems.push(`no way leads to ${cut.map(area => `"${area.id}"`).join(', ')}; every area needs a door, opening or path to its neighbour`);
  }
  return { level, problems };
}

// Lasting physical changes a chapter made to the place: a spill, a broken door, a fire.
export function cleanChanges(raw, level) {
  return (Array.isArray(raw) ? raw : []).map(item => ({ area: slug(item?.area), spot: cleanSpot(item?.spot), what: text(item?.what, 140) })).filter(item => item.what && areaOf(level, item.area)).slice(0, 12);
}

// ---- the staging of one panel ---------------------------------------------------------------

// { camera: { area, spot, facing }, who: [{ name, area, spot, facing, heading }] } or null.
// Without a level only the shape is kept (a director's edit of a chapter).
export function cleanStage(raw, level = null, problems = [], label = '') {
  if (!raw || typeof raw !== 'object') return null;
  const known = id => !level || Boolean(areaOf(level, id));
  const camera = { area: slug(raw.camera?.area), spot: cleanSpot(raw.camera?.spot), facing: dirOf(raw.camera?.facing) };
  const who = [];
  for (const item of (Array.isArray(raw.who) ? raw.who : []).slice(0, 10)) {
    const name = text(item?.name, 50), area = slug(item?.area);
    if (!name || who.some(other => other.name.toLowerCase() === name.toLowerCase())) continue;
    if (area !== GONE && !known(area)) { problems.push(`${label}"${name}" stands in "${area}", which is not an area of the plan`); continue; }
    const heading = slug(item?.heading);
    who.push({ name, area, spot: cleanSpot(item?.spot), facing: dirOf(item?.facing), heading: !level || level.exits.some(exit => exit.id === heading) || areaOf(level, heading) ? heading : '' });
  }
  if (!camera.area || !known(camera.area) || !camera.facing) { problems.push(`${label}"stage.camera" needs an area of the plan, a spot and a facing (n, ne, e, se, s, sw, w or nw)`); return who.length ? { camera: null, who } : null; }
  return { camera, who };
}

// Checks the three stagings of a chapter against the plan and fills each one in: whoever a
// panel leaves out stays where the panel before left them. `start` is where the last chapter
// ended (same plan only), `heroes` the cast's names, `pictures` each panel's picture text.
export function checkStaging(level, stages, { start = [], heroes = [], pictures = [], sizes = [], musts = [] } = {}) {
  const problems = [];
  let before = (start || []).filter(one => areaOf(level, one.area) && heroes.some(hero => same(hero, one.name)));
  const fromStart = new Set(before.map(one => one.name.toLowerCase()));
  const filled = stages.map((stage, index) => {
    if (!stage) { problems.push(`panel ${index + 1} has no "stage"`); return null; }
    const who = stage.who.filter(one => one.area !== GONE);
    for (const old of before) if (!stage.who.some(one => same(one.name, old.name))) who.push({ ...old, heading: '' });
    for (const one of who) {
      const old = before.find(other => same(other.name, one.name));
      if (!old) continue;
      const far = hops(level, old.area, one.area), most = index === 0 && fromStart.has(old.name.toLowerCase()) ? 2 : 1;
      if (far === Infinity) problems.push(`panel ${index + 1}: ${one.name} is in "${one.area}" but was in "${old.area}", and the plan has no way between them`);
      else if (far > most) problems.push(`panel ${index + 1}: ${one.name} jumps from "${old.area}" to "${one.area}" (${far} doorways away) in one step; show them passing through, or keep them nearer`);
    }
    const picture = String(pictures[index] || '').toLowerCase();
    for (const hero of heroes) if (picture.includes(hero.toLowerCase().split(/\s+/)[0]) && !who.some(one => same(one.name, hero))) problems.push(`panel ${index + 1}: the picture names ${hero}, but "stage.who" does not say where ${hero} is`);
    const full = { camera: stage.camera, who: who.slice(0, 10) };
    if (full.camera) {
      // A close-up or a detail has next to no room in it and may look back the other way.
      const side = viewSide(level, full.camera.area), tight = sizes[index] === 'close' || sizes[index] === 'detail';
      const along = viewSides(level, full.camera.area)[1];
      if (!tight && !facingsFor(side).includes(full.camera.facing) && !(along && facingsFor(along).includes(full.camera.facing))) problems.push(`panel ${index + 1}: in "${full.camera.area}" the camera always looks ${DIR_WORDS[side]} (it may turn to ${facingsFor(side).filter(dir => dir !== side).map(dir => DIR_WORDS[dir]).join(' or ')}), or the room comes out mirrored; it looks ${DIR_WORDS[full.camera.facing]} here. Stand it on the ${DIR_WORDS[OPPOSITE[side]]} side looking ${DIR_WORDS[side]}${along ? ` (or, since this place is narrow, at its ${DIR_WORDS[OPPOSITE[along]]} end looking ${DIR_WORDS[along]} along it)` : ''}, and turn the people so their faces show`);
      const view = viewOf(level, full);
      // A close-up or a detail may stand right by its subject, but it must still face it
      // (chapter 4, panel 3: the camera looked south-west, the patron it showed stood to its east).
      if (tight) {
        const eye = pointOf(level, full.camera.area, full.camera.spot), [fx, fy] = DIRS[full.camera.facing];
        for (const one of full.who) {
          if (!picture.includes(lastWord(one.name)) || one.area === GONE) continue;
          const at = pointOf(level, one.area, one.spot);
          if (!at || !eye) continue;
          const vx = at.x - eye.x, vy = at.y - eye.y, len = Math.hypot(vx, vy);
          if (len < 0.3) continue; // on the same spot: the shot frames them whichever way
          if ((vx * fx + vy * fy) / (len * Math.hypot(fx, fy)) < 0.45) problems.push(`panel ${index + 1}: the close shot shows ${one.name}, but the camera in "${full.camera.area}" looks ${DIR_WORDS[full.camera.facing]} and ${one.name} is not in front of it; turn the camera toward ${one.name}`);
        }
      }
      // A face the picture needs (a smile, a wave, a wince, a word) is never turned away: chapter 5
      // panel 2 had Marisol "forcing a bright smile" with her back to the camera, and the painter
      // turned her round, out of step with the plan.
      if (!tight && FACE_WORDS.test(picture)) for (const one of view.seen) if (/back to the camera/.test(one.turned) && picture.includes(lastWord(one.name)) && heroes.some(hero => same(hero, one.name))) problems.push(`panel ${index + 1}: the picture needs ${one.name}'s face, but ${one.name} faces ${DIR_WORDS[full.who.find(other => same(other.name, one.name))?.facing] || 'away'}, straight away from the camera; turn ${one.name} toward the camera or to the side, or stand the camera where it sees their face`);
      // A medium shot frames people from the waist up, so the camera stands near them (chapter 8:
      // a medium shot was staged with the camera 14 m from the people it showed).
      if (sizes[index] === 'medium') {
        const named = view.seen.filter(one => picture.includes(lastWord(one.name)));
        if (named.length && Math.min(...named.map(one => one.metres)) > 10) problems.push(`panel ${index + 1}: a medium shot, but the nearest person it shows is ${Math.min(...named.map(one => one.metres))} m from the camera; stand the camera within a few metres of them, or make it a wide shot`);
      }
      // The place the camera stands in is around and behind the camera, so it cannot also be
      // "behind" the people in front of it (chapter 5, panel 1: "the alley opening is behind
      // Marisol and Trundle" with the camera in the alley; the painter moved the camera to obey).
      const own = areaOf(level, full.camera.area);
      if (!tight && own?.kind === 'outside') {
        const words = own.name.toLowerCase().replace(article, '').split(/[^a-z]+/).filter(word => word.length > 3 && !GENERIC.has(word));
        for (const line of [picture, ...(musts[index] || []).map(item => String(item).toLowerCase())]) {
          const said = words.find(word => new RegExp(`(behind|beyond|in the background|at the back)[^.;]*\\b${word}\\b${WAY_OUT}|\\b${word}\\b[^.;]{0,30}\\b(is|are|lies|stands|shows|stays|looms|opens)\\s+(right\\s+)?(behind|in the background)`).test(line));
          if (said) { problems.push(`panel ${index + 1}: it puts the ${said} behind the people, but the camera itself stands in ${own.name}, so that is behind the camera, not in the picture; say what the camera really sees behind them, or move the camera`); break; }
        }
      }
      for (const hidden of view.unseen) if (picture.includes(lastWord(hidden.name)) && !tight) problems.push(`panel ${index + 1}: the picture shows ${hidden.name}, but the camera in "${full.camera.area}" looking ${DIR_WORDS[full.camera.facing]} cannot see them (${hidden.why}); move or turn the camera, or move ${hidden.name}`);
    }
    before = full.who;
    return full;
  });
  return { stages: filled, problems };
}

// What the camera of a staging sees, worked out on the grid: for each figure how far, where in
// the frame and which way it faces; and the doors, windows and fixed things in view.
export function viewOf(level, stage) {
  const eye = pointOf(level, stage.camera.area, stage.camera.spot), [fx, fy] = DIRS[stage.camera.facing];
  const length = Math.hypot(fx, fy), f = [fx / length, fy / length], right = [-f[1], f[0]];
  const place = point => {
    const vx = point.x - eye.x, vy = point.y - eye.y, dist = Math.hypot(vx, vy);
    const forward = vx * f[0] + vy * f[1], side = vx * right[0] + vy * right[1];
    const angle = Math.atan2(side, forward) * 180 / Math.PI, metres = Math.round(dist * level.cell);
    // Someone on the camera's own spot, or beside it, is not in the picture: the camera needs
    // room in front of it (the old rule counted anyone within 0.8 squares as seen, which let a
    // staging put the heroes on top of the camera).
    const close = forward * level.cell < 1.2;
    const inView = !close && Math.abs(angle) <= 62;
    return { inView, close, metres, depth: metres < 4 ? 'foreground' : metres < 10 ? 'middle distance' : 'background', side: Math.abs(angle) <= 15 ? 'centre' : angle < 0 ? 'left' : 'right' };
  };
  const seen = [], unseen = [];
  for (const one of stage.who) {
    const point = pointOf(level, one.area, one.spot);
    if (!point) continue;
    const at = place(point);
    // Into another room the camera sees only through a door or window that is itself in view.
    let through = '';
    if (one.area !== stage.camera.area && !(areaOf(level, one.area)?.kind === 'outside' && areaOf(level, stage.camera.area)?.kind === 'outside')) {
      const gap = level.exits.find(exit => ((exit.a === stage.camera.area && exit.b === one.area) || (exit.b === stage.camera.area && exit.a === one.area)) && place(exit.at).inView);
      if (!gap) { unseen.push({ name: one.name, why: 'a wall is between them' }); continue; }
      through = gap.name;
    }
    if (!at.inView) { unseen.push({ name: one.name, why: at.close && at.metres < 2 ? 'they stand on the camera\'s own spot; put the camera a few metres away from them' : 'they are behind or beside the camera' }); continue; }
    let turned = '';
    if (one.facing) {
      const [gx, gy] = DIRS[one.facing], glen = Math.hypot(gx, gy), toEye = [eye.x - point.x, eye.y - point.y], elen = Math.hypot(...toEye) || 1;
      const toward = (gx * toEye[0] + gy * toEye[1]) / (glen * elen), across = (gx * right[0] + gy * right[1]) / glen;
      const frame = across > 0 ? 'the right of the frame' : 'the left of the frame';
      // Someone on the move travels along the way they face. A line that only points near the
      // camera passes it at a distance: "facing the camera" made the painter drive a plow
      // straight at the bus shelter (chapter 8, panel 2), when it was going along the street.
      const pass = Math.abs(gx * toEye[1] - gy * toEye[0]) / glen * level.cell;
      const moving = Boolean(one.heading);
      if (moving && toward > 0.35 && pass >= 2.5) turned = `travelling toward ${frame} at an angle, on a line that passes about ${Math.round(pass)} m to the ${across > 0 ? 'left' : 'right'} of the camera: seen three-quarters from the front, going past, never coming straight at the camera`;
      else turned = at.metres < 1 ? '' : toward > 0.85 ? 'facing the camera' : toward < -0.85 ? 'back to the camera, facing away from it' : toward > 0.35 ? `turned three-quarters toward the camera, facing ${frame}` : toward < -0.35 ? `seen three-quarters from behind, facing ${frame}` : `in profile, facing ${frame}`;
    }
    // A heading that names the area they are already in means moving along it, not toward it.
    const target = !one.heading ? '' : one.heading === one.area ? '' : level.exits.find(exit => exit.id === one.heading)?.name || areaOf(level, one.heading)?.name || '';
    seen.push({ name: one.name, area: one.area, ...at, turned, heading: target, through });
  }
  seen.sort((a, b) => a.metres - b.metres);
  // Fixed things are listed for the camera's own area only: next door they are behind a wall.
  const areas = new Set([stage.camera.area]);
  // Which wall of the camera's own area a door is in, as the camera sees it: the far wall, or
  // the left or right side wall. "Behind the people, left of the frame" alone let the painter
  // put a side-wall door on the far wall.
  const ahead = viewSide(level, stage.camera.area), camRoom = areaOf(level, stage.camera.area);
  const wallOf = exit => {
    const s = exit.a === stage.camera.area ? exit.side : OPPOSITE[exit.side];
    if (camRoom?.kind === 'outside') return '';
    return s === ahead ? 'far wall, facing the camera' : s === RIGHT_OF[ahead] ? 'right-hand side wall, running away from the camera' : s === RIGHT_OF[OPPOSITE[ahead]] ? 'left-hand side wall, running away from the camera' : 'wall behind the camera';
  };
  const exits = level.exits.filter(exit => exit.a === stage.camera.area || exit.b === stage.camera.area).map(exit => ({ id: exit.id, name: exit.name, kind: exit.kind, look: exit.look, wall: wallOf(exit), ...place(exit.at) })).filter(exit => exit.inView && exit.metres >= 1).sort((a, b) => a.metres - b.metres).slice(0, 4);
  const fixed = [...level.things.map(thing => ({ name: thing.name, note: thing.note, area: thing.area, spot: thing.spot })), ...level.marks.map(mark => ({ name: mark.what, note: '', area: mark.area, spot: mark.spot }))]
    .filter(thing => areas.has(thing.area)).map(thing => ({ name: thing.name, note: thing.note, ...place(pointOf(level, thing.area, thing.spot)) })).filter(thing => thing.inView).sort((a, b) => a.metres - b.metres).slice(0, 5);
  return { seen, unseen, exits, things: fixed };
}

// Statements about the layout of one panel that a picture check can verify by eye, worked out
// from the plan: who is plainly nearer the camera, who is on which side, which way out shows
// on which side. Only for what the picture names. A wrong camera then counts as a mistake and
// is painted again (chapter 5, panel 1 passed every check with the camera moved).
export function layoutChecks(level, stage, { size = 'wide', picture = '' } = {}) {
  if (!level || !stage?.camera || !areaOf(level, stage.camera.area) || size === 'close' || size === 'detail') return [];
  const view = viewOf(level, stage), words = String(picture).toLowerCase();
  const named = view.seen.filter(one => words.includes(lastWord(one.name)));
  const out = [];
  const done = new Set();
  for (let i = 0; i < named.length && out.length < 2; i += 1) for (let j = i + 1; j < named.length && out.length < 2; j += 1) {
    const a = named[i], b = named[j];
    if (done.has(b.name)) continue;
    if (b.metres >= a.metres * 1.7 && b.metres - a.metres >= 4) done.add(b.name), out.push(`${a.name} is plainly nearer the camera, and drawn larger, than ${b.name}.`);
    else if (a.side !== b.side && a.side !== 'centre' && b.side !== 'centre') out.push(`${a.name} is on the ${a.side} of the picture and ${b.name} on the ${b.side}.`);
  }
  const ways = view.exits.filter(exit => exit.side !== 'centre' && (exit.wall || '').includes('side') && words.includes(lastWord(exit.name)));
  if (ways.length && out.length < 3) out.push(`${ways[0].name} is on the ${ways[0].side} side of the picture.`);
  return out.slice(0, 3);
}

// What one panel's camera really sees, worked out on the plan, for the shot checker: plain facts
// it can hold the picture text against.
export function cameraFacts(level, stage, size = 'wide') {
  if (!level || !stage?.camera || !areaOf(level, stage.camera.area)) return ['No camera on the plan for this panel.'];
  const view = viewOf(level, stage), own = areaOf(level, stage.camera.area), tight = size === 'close' || size === 'detail';
  const ahead = viewSide(level, own.id);
  const behind = level.exits.filter(exit => (exit.a === own.id || exit.b === own.id) && !view.exits.some(item => item.id === exit.id));
  return [
    `Shot size: ${size}. The camera stands in ${where(level, stage.camera.area, stage.camera.spot)} (${own.kind === 'outside' ? 'outdoors' : 'indoors'}) and looks ${DIR_WORDS[stage.camera.facing]}.${own.kind === 'outside' ? ` The camera's own place, ${own.name}, is around and behind the camera.` : ''}`,
    ...(view.seen.length ? view.seen.map(one => (tight ? `Framed if the picture names them: ${one.name}${one.turned ? `, ${one.turned}` : ''}.` : `In view: ${one.name}, about ${Math.max(1, one.metres)} m from the camera, ${one.side === 'centre' ? 'centre' : one.side} of the picture${one.turned ? `, ${one.turned}` : ''}${one.through ? `, seen through ${one.through}` : ''}.`)) : ['Nobody on the plan is in view.']),
    ...view.unseen.map(one => `NOT in view: ${one.name} (${one.why}).`),
    ...(tight ? ['A close or detail shot: only the people it frames, the place a soft background.'] : view.exits.map(exit => `Way out in view: ${exit.name}, ${exit.side === 'centre' ? 'centre' : exit.side} of the picture, about ${exit.metres} m away${exit.wall ? `, in the ${exit.wall}` : ''}.`)),
    ...(behind.length ? [`Behind the camera or out of frame, so NOT in the picture: ${behind.map(exit => exit.name).join(', ')}.`] : []),
    ...(own.edges ? [`The sides of ${own.name}: ${Object.entries(own.edges).map(([side, what]) => `${wallWords[side]} ${what}`).join(', ')}.`] : []),
  ].filter(Boolean);
}

// ---- words for the models -------------------------------------------------------------------

const where = (level, areaId, spot) => { const area = areaOf(level, areaId); return area ? `${spot === 'centre' ? 'the middle' : `the ${DIR_WORDS[spot]} part`} of ${area.name}` : areaId; };

// The plan as text, for the planner, the writer and the sceptical reader.
export function levelBrief(level, { start = null, before = Infinity } = {}) {
  const letters = 'ABCDEFGHIJ';
  const rows = Array.from({ length: GRID.h }, (_, y) => Array.from({ length: GRID.w }, (_, x) => { const index = level.areas.findIndex(area => x >= area.x && x < area.x + area.w && y >= area.y && y < area.y + area.h); return index < 0 ? '.' : letters[index]; }).join(''));
  const marks = level.marks.filter(mark => mark.n < before);
  return [
    `THE PLACE, AS A FLOOR PLAN: "${level.name}" (plan id "${level.id}"). ${level.summary}`,
    `Seen from above on a grid ${GRID.w} squares wide (x, west to east) and ${GRID.h} deep (y, north to south). North is up. One square is about ${level.cell} m.`,
    rows.map(row => `  ${row}`).join('\n'),
    'Areas:',
    ...level.areas.map((area, index) => `- ${letters[index]} = "${area.id}" (${area.name}; ${area.kind === 'outside' ? 'outdoors' : 'indoors'}; ${area.w * level.cell} m west to east, ${area.h * level.cell} m north to south; camera side: always seen from the ${DIR_WORDS[OPPOSITE[viewSide(level, area.id)]]}, looking ${DIR_WORDS[viewSide(level, area.id)]}${viewSides(level, area.id)[1] ? `; being narrow, it may also be seen along its length from the ${DIR_WORDS[OPPOSITE[viewSides(level, area.id)[1]]]} end, looking ${DIR_WORDS[viewSides(level, area.id)[1]]}` : ''})${area.look ? `: ${area.look}` : ''}${area.edges ? `; edges: ${Object.entries(area.edges).map(([side, what]) => `${wallWords[side]} ${what}`).join(', ')}` : ''}`),
    'Ways through (the ONLY ones; a wall without one of these cannot be passed):',
    ...(level.exits.length ? level.exits.map(exit => `- "${exit.id}" (${exit.name}; ${exit.kind}${exit.passable ? '' : ', cannot be walked through'}) in the ${wallWords[exit.side]} wall of "${exit.a}", ${exit.b ? `leading to "${exit.b}"` : `leading off the plan${exit.to ? ` to ${exit.to}` : ''}${exit.leads ? ` (the plan "${exit.leads}" is on the other side)` : ''}`}${exit.look ? `: ${exit.look}` : ''}`) : ['- none']),
    ...(level.areas.some(area => area.kind === 'outside') ? ['Outdoor areas that touch are open to each other.'] : []),
    ...(level.things.length ? ['Fixed things:', ...level.things.map(thing => `- ${thing.name}: ${where(level, thing.area, thing.spot)}${thing.note ? ` (${thing.note})` : ''}`)] : []),
    ...(marks.length ? ['Changed by earlier chapters (still so):', ...marks.map(mark => `- ${mark.what}: ${where(level, mark.area, mark.spot)}`)] : []),
    ...(start?.length ? ['Where everyone was when the last chapter ended:', ...start.map(one => `- ${one.name}: ${where(level, one.area, one.spot)}`)] : []),
  ].join('\n');
}

// One line per panel, for the sceptical reader and the trace.
export function stageLine(level, stage) {
  if (!stage?.camera) return 'no staging';
  return `Camera in ${where(level, stage.camera.area, stage.camera.spot)}, looking ${DIR_WORDS[stage.camera.facing]}. ${stage.who.map(one => `${one.name}: ${where(level, one.area, one.spot)}${one.facing ? `, facing ${DIR_WORDS[one.facing]}` : ''}${one.heading ? `, heading for "${one.heading}"` : ''}`).join('; ')}.`;
}

// What the painter is told about one panel, worked out from the plan. A wide or full shot gets
// distances and the doors and fixed things in view. A nearer shot is framed by its shot size,
// not by where the camera stands on the grid, so it gets only the order of depth, the sides and
// who faces where, for the people its picture names; a close-up or detail gets no surroundings.
export function stageBrief(level, stage, { size = 'wide', picture = '' } = {}) {
  if (!level || !stage?.camera || !areaOf(level, stage.camera.area)) return [];
  const view = viewOf(level, stage), room = areaOf(level, stage.camera.area);
  const whole = size === 'wide' || size === 'full', tight = size === 'close' || size === 'detail';
  const words = String(picture).toLowerCase();
  // A proper name counts by any of its words ("Marisol"); a thing by its head noun only, so "the
  // diner kitchen" does not name "the diner patrons".
  const named = name => { const low = String(name).toLowerCase().trim(); const parts = low.replace(article, '').split(/\s+/); return (article.test(low) ? [parts.at(-1)] : parts).some(word => word.length > 2 && new RegExp(`\\b${word.replace(/[^a-z0-9]/g, '')}`).test(words)); };
  const far = thing => `${thing.depth}, ${thing.side === 'centre' ? 'centre of the frame' : `${thing.side} of the frame`}`;
  const side = one => (one.side === 'centre' ? 'centre of the frame' : `${one.side} of the frame`);
  const rest = one => `${one.turned ? `, ${one.turned}` : ''}${one.heading ? `, moving toward ${one.heading}` : ''}.`;
  // Whoever stands in another area is seen only through a door or window: never beside the
  // people in this room. (Panel 1 of chapter 3 put Trundle, outside, "beside Marisol", and the
  // patrons, in the dining room, behind her in the kitchen.)
  const inside = view.seen.filter(one => !one.through), outsideSeen = view.seen.filter(one => one.through && (whole || named(one.name)));
  const main = whole ? inside : inside.filter(one => named(one.name));
  const beyond = whole || tight || !main.length ? [] : inside.filter(one => !named(one.name) && one.metres > main.at(-1).metres);
  const doorLine = name => { const exit = view.exits.find(item => item.name === name); return exit ? ` (${exit.wall ? `in the ${exit.wall}, ` : ''}${side(exit)})` : ''; };
  const glimpsed = tight ? [] : [...new Set(outsideSeen.map(one => one.through))].map(gap => `- Through ${gap}${doorLine(gap)}, on the other side of the wall and NOT in this ${room.kind === 'outside' ? 'area' : 'room'}: ${outsideSeen.filter(one => one.through === gap).map(one => `${one.name}${rest(one).replace(/\.$/, '')}`).join('; ')}. Draw ${outsideSeen.filter(one => one.through === gap).length > 1 ? 'them' : 'it'} only as far as the opening shows, beyond the doorway, smaller than anyone in the room.`);
  const people = whole
    ? main.map(one => `- ${one.name}: ${far(one)}, about ${Math.max(1, one.metres)} m from the camera${rest(one)}`)
    : main.map((one, index) => `- ${one.name}: ${index === 0 ? 'nearest the camera' : one.metres === main[index - 1].metres ? `beside ${main[index - 1].name}, as near as they are` : `further back than ${main[index - 1].name}`}, ${side(one)}${rest(one)}`);
  if (!people.length && !glimpsed.length && !view.unseen.length) return [];
  return [
    'STAGING. This picture is one camera position on a floor plan that every panel of the chapter shares. Where people and things stand below is worked out from that plan and is binding; it wins over anything vaguer in the description.',
    `The camera stands in ${where(level, stage.camera.area, stage.camera.spot)} and looks ${DIR_WORDS[stage.camera.facing]}.${room.look ? (tight ? ` Behind them, softly out of focus, is this place, never a blank background: ${room.look}` : ` This place: ${room.look}`) : ''}`,
    ...people,
    ...(people.length > 1 ? ['Keep that order of depth: whoever is listed nearer is drawn larger and in front, and nobody swaps sides.'] : []),
    ...glimpsed,
    ...(beyond.length ? [`Far behind them, small, only where the frame takes it in: ${beyond.map(one => `${one.name} (${side(one)})`).join(', ')}.`] : []),
    ...(tight ? [] : view.exits.filter(exit => whole || exit.depth !== 'foreground').map(exit => `- ${room.kind === 'outside' ? 'At the edge of this ground' : `In the ${exit.wall}`}, ${whole ? far(exit) : `behind the people, ${side(exit)}`}: ${exit.name} (${exit.kind}${exit.look ? `; ${exit.look}` : ''}). Draw it there, the same as in every other panel.`)),
    ...(whole ? view.things.map(thing => `- ${thing.name}${thing.note ? ` (${thing.note})` : ''}: ${far(thing)}.`) : []),
    ...(view.unseen.length ? [`Not in this picture, because ${view.unseen.length > 1 ? 'they are' : 'it is'} behind the camera or behind a wall: ${view.unseen.map(one => one.name).join(', ')}. Do not draw ${view.unseen.length > 1 ? 'them' : 'it'}.`] : []),
    ...(tight ? [] : ['Add no door, window, stairs or opening that is not listed here.']),
  ];
}

// The level designer's brief: draw the plan for where this chapter happens, or keep the one in use.
// Who was on their way out of the plan when the last chapter ended: [{ names, exit }] for every
// way off the plan someone was heading for.
export function leavingOf(level, who = []) {
  const out = [];
  for (const exit of (level?.exits || []).filter(item => !item.b && item.passable)) {
    const names = who.filter(one => one.heading === exit.id).map(one => one.name);
    if (names.length) out.push({ names, exit });
  }
  return out;
}

export function designerPrompt({ world, place, earlier, course, current, known = [], start = null, heroes = [], chapterN = 1, note = '', leaving = [] }) {
  const system = [
    'You are the level designer of a comic that is written one chapter at a time. Like a game master drawing a battle map before a session, you draw the floor plan of the place where the next chapter happens. The writer must then move the characters through your doors, and the painter draws every panel from your plan, so that readers always know where everyone is and how they got there. Readers never see the plan itself.',
    `The plan is a top-down grid ${GRID.w} squares wide (x from 0 in the west) and ${GRID.h} deep (y from 0 in the north). North is up. You choose how many metres one square is ("cell", 1 to 100) so that the whole place fits: a diner is about 2, a village street about 5, a stretch of valley about 50.`,
    'Rules:',
    '- Areas are rectangles of whole squares that never overlap: rooms, corridors, and the outdoor ground directly outside (street, yard, car park). Always include what lies just outside each way out of a building, so that leaving it can be shown. 2 to 8 areas; they need not fill the grid.',
    '- Two areas that are joined by a way through must share a wall on the grid (their rectangles touch along a side). Every area can be reached.',
    '- Ways through are doors, openings, stairs, gates, hatches and paths, each joining two areas ("a" and "b"), or leading off the plan ("b": null, with "side" n, e, s or w and "to" saying where). Windows go in the same list with "kind": "window"; they can be seen through but not walked through.',
    '- Lay it out the ordinary way such a place is built, so nobody is surprised: a kitchen behind the counter with a back door to the yard, a front door onto the street. Respect everything earlier chapters showed or said about the place (a door mentioned at the rear is at the rear).',
    '- "look" is for the painter: materials, colours and light of an area in at most 30 words; for a way through, what it looks like in at most 20 words (e.g. green double swing doors with round windows), so it is drawn the same every time.',
    '- Every area has a camera side, "view": the one direction (n, e, s or w) in which the camera looks in every picture of that area, like the open side of a stage set. Readers then always see the room the same way round, with each door on the same side of the picture. Choose it so that the ways through that matter are on the far wall or the side walls, never behind the camera: a kitchen entered from the south and left by a back door in the north is best seen looking west or east, with one door on each side.',
    '- "things" are the few fixed things that matter for moving and hiding: counter, rows of booths, a parked truck, a frozen fountain. At most 10, each in an area and a part of it ("spot": centre, n, ne, e, se, s, sw, w or nw).',
    '- "start" says where each hero, and anyone else present, is as the chapter begins.',
    'If a plan is in use and the chapter stays in that place, do not redraw it: answer { "use": "<its id>", "start": [...] }. If the chapter returns to a place with an earlier plan, use that one the same way. Draw a new plan when the chapter happens somewhere no plan covers; then include the way the heroes arrive as a way through.',
    '- The heroes move on, and the plans move with them, like the next map of a dungeon. When the course takes them out through a way that leads off the plan (a road, an alley to the town, a trail), or anywhere the plan does not show, draw the plan of where they are going, with the way they came in as its entrance, and start them there. Do not stretch the old plan or pretend the new place is a corner of it. If the chapter moves between two places, draw the one where most of it happens and put the other at its edge as an area. The old plan is kept and can be used again by id if they come back.',
    '- Outdoor ground has edges like a room has walls. For every outdoor area, "edges" says what bounds each side that does not open onto another area of the plan: { "n": "brick backs of shops", "s": "chain-link fence", "e": "open", "w": "snowbank and pines" }. An alley is a narrow strip between two walls; a street has the fronts of buildings on both sides. Nothing is left for the painter to invent.',
    '- Draw a place deep enough to stand back in: a room or yard at least 4 m in the direction the camera looks. A long, narrow place (an alley, a corridor, a street) is seen along its length, so its "view" runs along it.',
    '- "arrive": whenever the chapter is on a different plan from the one in use (a new plan, or an earlier one used again), say how the heroes got there: "from" is the id of the way off the plan in use that they left by, "entrance" the id of the way off the new plan ("b": null) that they come in by. The two plans are then joined there, like two maps of a dungeon, so a later chapter that goes back through it returns to the same place. Leave it empty when the chapter stays on the plan in use.',
    'Reply with one JSON object only:',
    '{ "use": "id of an existing plan, or empty", "arrive": { "from": "way-off id on the plan in use, or empty", "entrance": "way-off id on the plan of this chapter, or empty" }, "level": null or { "name": "short name of the place", "summary": "one sentence", "cell": 2, "areas": [ { "id": "short-id", "name": "...", "kind": "room | outside", "x": 0, "y": 0, "w": 6, "h": 5, "view": "n | e | s | w", "look": "...", "edges": { "n": "...", "s": "..." } } ], "exits": [ { "id": "short-id", "name": "...", "kind": "door | opening | window | stairs | gate | hatch | path", "a": "area id", "b": "area id or null", "side": "", "to": "", "look": "..." } ], "things": [ { "name": "...", "area": "area id", "spot": "centre", "note": "" } ] }, "start": [ { "name": "...", "area": "area id", "spot": "centre" } ] }',
  ].join('\n');
  const user = [
    `WORLD:\n${world.map(line => `- ${line}`).join('\n')}`,
    `HEROES: ${heroes.join(', ')}`,
    place ? `WHERE THEY ARE NOW (from the story's notes): ${place}` : '',
    earlier ? `WHAT THE LAST CHAPTER SHOWED OF THE PLACE (pictures and words, in order):\n${earlier}` : '',
    current ? `THE PLAN IN USE:\n${levelBrief(current, { start, before: chapterN })}` : 'There is no plan in use yet.',
    known.length ? `EARLIER PLANS (reusable by id):\n${known.map(level => `- "${level.id}" (${level.name}${level.summary ? `: ${level.summary}` : ''})${level.exits.filter(exit => !exit.b).length ? `; ways off it: ${level.exits.filter(exit => !exit.b).map(exit => `"${exit.id}" (${exit.name}${exit.to ? `, to ${exit.to}` : ''}${exit.leads ? `, joins plan "${exit.leads}"` : ''})`).join(', ')}` : ''}`).join('\n')}` : '',
    leaving.length ? `ON THEIR WAY OUT: when the last chapter ended, ${leaving.map(item => `${item.names.join(' and ')} ${item.names.length > 1 ? 'were' : 'was'} heading out through "${item.exit.id}" (${item.exit.name}${item.exit.to ? `, toward ${item.exit.to}` : ''})${item.exit.leads ? `, which leads to the plan "${item.exit.leads}": use that plan` : ''}`).join('; ')}. Unless the course keeps them here, this chapter happens on the far side of that way: ${leaving.some(item => item.exit.leads) ? 'use the plan it leads to' : 'draw that place'}, and set "arrive".` : '',
    course ? `WHAT HAPPENS IN THE NEXT CHAPTER:\n${course}` : '',
    note ? `THE DIRECTOR'S NOTE FOR THIS CHAPTER (follow what it says about the place):\n${note}` : '',
  ].filter(Boolean).join('\n\n');
  return { system, user };
}

// What the writer is told about staging, added to the narrator's instructions when a plan exists.
export const STAGING_RULES = [
  'STAGING ON THE FLOOR PLAN. The user message holds a floor plan of the place. It is the truth about this place: the pictures are drawn from it, so write the chapter as moves on that plan.',
  '- Every panel carries a "stage": { "camera": { "area": "area id", "spot": "centre | n | ne | e | se | s | sw | w | nw", "facing": "n | ne | e | se | s | sw | w | nw" }, "who": [ { "name": "exactly the name used in the picture", "area": "area id", "spot": "centre | n | ne | ...", "facing": "the compass direction they face", "heading": "id of the way through or area they are moving toward, or empty" } ] }. "who" lists everyone and everything that matters in the scene at that moment, in the frame or not: each hero, other people, a crowd (as one entry), a creature, a hazard such as a spill or a fire, an important object. Whoever a panel leaves out stays where the panel before left them; to take someone out of the scene give them "area": "gone". Someone or something that is carried, or shut inside something else (a gnome locked in a hatch, a letter in a pocket), is not in "who" while it is inside: put it back with its own position when it comes out.',
  '- People move only through the ways the plan lists. Between one panel and the next, anyone moves at most through one doorway into the neighbouring area. There is no door, window, corridor or shortcut that the plan does not have; if the heroes need one that is not there, they do not get it.',
  '- Work out the route before you write. To get away, the heroes head for a way out that lies away from whoever is after them, and each panel shows them nearer to it. They never run toward the people they flee, and a pursuer does not turn up ahead of them unless the plan gives it another way round and a panel shows it. Anything the heroes put down to slow a pursuer (a spill, a barricade, a shut door) lies between them and the pursuer, never across their own way out.',
  '- The first time a way out matters, the picture shows it where the plan puts it, and a caption or a line says in plain words where it is ("the kitchen door, behind the counter at the back"). The reader must know where the heroes are going before they get there.',
  '- When the heroes pass into another area, the next picture is set there with the way they came through visible behind them, and the caption opens by saying where they are now and how they got there ("Through the kitchen and out of the back door into the yard.").',
  '- When people move through the place, one panel (usually the first) is wide enough to show the room, where everyone stands in it, and the way out they are about to use.',
  '- Each area has a camera side, given in the plan ("always seen from the south, looking north"). In every panel set in that area the camera looks that way, or half a turn to either side of it (looking north: also north-west or north-east), and it stands on that side of the people. Never turn it round: a picture taken the other way shows the room mirrored, with the doors on the wrong sides, and the reader loses their bearings. Only a close-up or a detail shot may look back the other way. Vary the pictures by shot size, by where the camera stands along its side and by height, not by turning it round.',
  '- Choose each camera so that it sees what the panel is about: stand it where a person could stand, and face it toward the people in the picture. Whoever is behind the camera is not in the picture. Whoever speaks in a panel must not have their back to the camera: stand the camera where it sees their face. Vary the camera from panel to panel.',
  '- The "picture" text must agree with the stage: say who is nearer and who is further, who faces whom, and what is behind them, using the plan\'s own names for rooms and doors.',
  '- "changes" (top level) lists lasting physical changes this chapter made to the place: [ { "area": "area id", "spot": "...", "what": "plain words, e.g. hot soup spilled across the floor, slippery" } ]. Empty when there are none.',
].join('\n');
