// The world map of a novel-mode story (Lorentz 2026-12-13: "if we've established a world, surely
// we can also have a map for this world... show it to the user as well... fog of war... the map
// is being updated as we're scrolling down"). A cartographer call after each chapter keeps the
// map: where every place is, the lanes and streams between them, the woods and scree around. Each
// page of the chapter says where it happens and what it shows for the first time, and the reader
// clears the fog over exactly those things as the page is read. Places the bible knows and the
// pages have not shown stay on the server. The writer reads the whole map, so distances and
// directions stay the same from chapter to chapter.
// Pure functions; the engine does the call.

const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const num = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));
const slug = value => String(value ?? '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 40);

export const PLACE_KINDS = ['city', 'town', 'village', 'house', 'hut', 'workshop', 'shop', 'inn', 'hall', 'farm', 'pen', 'mill', 'mine', 'quarry', 'shrine', 'tower', 'ruin', 'camp', 'peak', 'pass', 'bridge', 'ford', 'spring', 'well', 'cave', 'gate', 'dock', 'landmark', 'spot'];
export const LINE_KINDS = ['road', 'lane', 'path', 'track', 'river', 'stream', 'ridge', 'wall', 'cliff'];
export const AREA_KINDS = ['mountains', 'forest', 'scree', 'water', 'field', 'pasture', 'marsh', 'snow', 'rock', 'town', 'yard'];
const kindOf = (value, kinds, fallback) => { const kind = String(value || '').toLowerCase().trim(); return kinds.includes(kind) ? kind : kinds.find(item => kind.includes(item)) || fallback; };

export const emptyAtlas = () => ({ maps: [], places: [], lines: [], areas: [] });

// Coordinates: every map is 100 across, x grows east, y grows south (north is up). A place
// beyond the edge (a city six days away) keeps its true direction, out to 300 from the middle.
const coord = value => clamp(Math.round(num(value, 50) * 10) / 10, -250, 350);

export function cartographerPrompt({ setting = '', home = [], atlas = null, pages = [], n = 1, painted = [] }) {
  const first = !atlas || !atlas.places?.length;
  const system = [
    'You are the cartographer of a long serial novel. You keep the map of its world, so that where a place is, how far, and in which direction stays the same in every chapter. Readers see this map, cleared of fog bit by bit as the pages show places, so it must agree with the text exactly. Where the text leaves something open (which side of the lane, how far up the slope) choose what is plausible for the land and the people, and keep to it afterwards.',
    'MAPS. There are two scales. "region": the country around, some tens of km across: settlements, peaks, passes, rivers, the roads and tracks between settlements. Every settlement where scenes happen also has its own local map, whose id is the settlement\'s id: a few hundred metres to a few km across, with its buildings, lanes, yards, streams, slopes and the spots just outside it where scenes happen. Give each map its "km" across.',
    'COORDINATES. Each map is a square 0 to 100: x grows to the east, y grows to the south (north is up). Spread things out so labels do not collide; two places are never closer than 6 apart. A place beyond the map\'s edge (a city days away) gets coordinates outside 0 to 100 in its true direction, for example y 220 for far to the south, and the line that leads there says how long the journey is.',
    'THINGS. "places" are points: { "id", "name", "kind" (' + PLACE_KINDS.join(', ') + '), "map" (the map it is drawn on), "x", "y", "note" (one short line a reader of the pages could write: no secrets, nothing the pages have not shown) }. "lines" are roads, lanes, paths, tracks, rivers, streams, ridges, walls, cliffs: { "id", "name" (or ""), "kind" (' + LINE_KINDS.join(', ') + '), "map", "points": [[x, y], ...] (2 to 8 points, following the land), "from" and "to" (place ids it joins, or ""), "time" (how long on foot, if the text says or implies it, else "") }. "areas": { "id", "name" (or ""), "kind" (' + AREA_KINDS.join(', ') + '), "map", "x", "y", "rx", "ry" (half width and half height) }.',
    'IDS are short, lowercase, words joined by dashes, and never change. Keep everything already on the map where it is; only if the new pages contradict it, move it and say why in "moved".',
    'THE LAND. Readers see the land of every map from the start (mountains, woods, scree, fields, water, rivers, streams, ridges, cliffs); what people built and named landmarks appear only once a page shows them. So draw the land fully and generously on each map, as the setting describes it: mountain ranges (areas of kind "mountains"), woods, slopes, lakes, rivers and streams with their real courses, so the map is a landscape, not an empty page. At least 6 land features on the region map and 5 on each local map, among them every stream, river, slope and wood the text mentions (a place named after a stream also gets that stream as a line), and the road that leads to any far place.',
    painted.length ? `THESE MAPS ARE ALREADY PAINTED, so their land is fixed (add, move or remove no area, river, stream, ridge or cliff on them; places and lanes may still be added): ${painted.join(', ')}.` : '',
    first ? 'THIS IS THE FIRST CHAPTER WITH A MAP. Lay out the whole home ground of the bible too, also the places the pages have not shown yet (they stay under fog until a page shows them), and the region around it.' : 'Add what the new pages bring: new places, lanes and areas, and anything they make clear about the old ones. Do not repeat things that have not changed.',
    'EVERY SPOT WHERE A SCENE HAPPENS IS A PLACE: a page set on a path, at a rockslide, under a wall gets its own place (kind "spot" if nothing fits) where the text puts it, unless it is plainly inside or right at a place already on the map. A town, city or landmark that is only spoken of is a place too (beyond the edge if it is far).',
    'PAGES. For every page: "here", the id of the place where the page\'s scene is set (standing outside or against a building counts as that building; if the page moves, where it ends; "" only for a page with no place at all), "who", the names of the people present there on the page (as the text names them, at most 4), and "reveal", the ids of the map things this page shows or names for the first time to a reader: the place it happens in, a building entered, the lane or path walked (lines too), the slope or wood crossed (areas too), the stream knelt in, a town spoken of and the road to it. Only what the page\'s own text shows or names, never what the bible knows and the pages do not.',
    'Reply with one JSON object only, no markdown: { "maps": [ { "id": "region", "name": "", "km": 30 } ], "places": [], "lines": [], "areas": [], "moved": [], "pages": [ { "page": 1, "here": "", "who": [], "reveal": [] } ] }',
  ].filter(Boolean).join('\n');
  const user = [
    `THE SETTING (the writers' notes): ${setting}`,
    home.length ? `THE HOME GROUND (where most chapters happen):\n${home.map(place => `- ${place.name}: ${place.what}`).join('\n')}` : '',
    first ? 'THE MAP SO FAR: empty.' : `THE MAP SO FAR:\n${JSON.stringify(compact(atlas))}`,
    `\nCHAPTER ${n}, PAGE BY PAGE:\n${pages.map((page, index) => `[page ${index + 1}]\n${text(page, 1600)}`).join('\n\n')}`,
  ].filter(Boolean).join('\n');
  return { system, user };
}

// What the cartographer is shown of the map: no reveal bookkeeping.
const compact = atlas => ({
  maps: atlas.maps,
  places: atlas.places.map(({ id, name, kind, map, x, y }) => ({ id, name, kind, map, x, y })),
  lines: atlas.lines.map(({ id, name, kind, map, points, from, to, time }) => ({ id, name, kind, map, points, from, to, time })),
  areas: atlas.areas.map(({ id, name, kind, map, x, y, rx, ry }) => ({ id, name, kind, map, x, y, rx, ry })),
});

// Merge the cartographer's reply into the map. Returns { atlas, pages: [{ here, reveal }] } with
// each newly revealed thing stamped with the chapter and page (counted from 0) that showed it.
export function mergeAtlas(old, raw, { n, pageCount, texts = [], fixed = [] }) {
  // Maps whose land is already painted keep their land: no area or river added, moved or dropped.
  const painted = new Set(fixed);
  const LAND = ['river', 'stream', 'ridge', 'cliff'];
  const atlas = structuredClone(old && old.places ? old : emptyAtlas());
  const byId = (list, id) => list.find(item => item.id === id);
  for (const item of Array.isArray(raw?.maps) ? raw.maps.slice(0, 12) : []) {
    const id = slug(item?.id);
    if (!id) continue;
    const map = byId(atlas.maps, id) || (atlas.maps.push({ id, name: '', km: 1 }), atlas.maps.at(-1));
    map.name = text(item.name, 60) || map.name;
    map.km = clamp(num(item.km, map.km), 0.05, 2000);
  }
  if (!byId(atlas.maps, 'region')) atlas.maps.unshift({ id: 'region', name: 'The region', km: 30 });
  // A place drawn on a local map the reply forgot to list still gets that map.
  const named = new Set([...atlas.places.map(place => place.id), ...(Array.isArray(raw?.places) ? raw.places : []).map(place => slug(place?.id || place?.name))]);
  for (const item of [raw?.places, raw?.lines, raw?.areas].flatMap(list => (Array.isArray(list) ? list : []))) {
    const id = slug(item?.map);
    if (id && id !== 'region' && named.has(id) && !byId(atlas.maps, id)) atlas.maps.push({ id, name: '', km: 1.5 });
  }
  const mapIds = () => new Set(atlas.maps.map(map => map.id));
  const mapOf = (value, fallback) => (mapIds().has(slug(value)) ? slug(value) : fallback || 'region');
  const known = () => new Set([...atlas.places, ...atlas.lines, ...atlas.areas].map(item => item.id));
  const upsert = (list, item, make) => {
    const id = slug(item?.id || item?.name);
    if (!id) return;
    const was = byId(list, id);
    const next = make(item, id, was);
    if (!next) return;
    if (was) Object.assign(was, next); else list.push(next);
  };
  for (const item of Array.isArray(raw?.places) ? raw.places.slice(0, 40) : []) {
    upsert(atlas.places, item, (place, id, was) => ({
      id, name: text(place.name, 60) || was?.name || id, kind: kindOf(place.kind, PLACE_KINDS, was?.kind || 'spot'),
      map: mapOf(place.map, was?.map),
      x: coord(place.x ?? was?.x), y: coord(place.y ?? was?.y), note: text(place.note, 200) || was?.note || '',
      n: was?.n ?? null, page: was?.page ?? null,
    }));
  }
  const placeIds = new Set(atlas.places.map(place => place.id));
  for (const item of Array.isArray(raw?.lines) ? raw.lines.slice(0, 40) : []) {
    upsert(atlas.lines, item, (line, id, was) => {
      const map = mapOf(line.map, was?.map);
      if (painted.has(map) && LAND.includes(kindOf(line.kind, LINE_KINDS, was?.kind || 'path'))) return was ? { ...was, name: was.name || text(line.name, 60) } : null;
      const points = (Array.isArray(line.points) ? line.points : []).slice(0, 10).map(point => [coord(point?.[0] ?? point?.x), coord(point?.[1] ?? point?.y)]);
      const from = placeIds.has(slug(line.from)) ? slug(line.from) : was?.from || '', to = placeIds.has(slug(line.to)) ? slug(line.to) : was?.to || '';
      const ends = [from, to].map(end => atlas.places.find(place => place.id === end && place.map === map)).filter(Boolean);
      const path = points.length >= 2 ? points : ends.length === 2 ? ends.map(place => [place.x, place.y]) : was?.points || [];
      if (path.length < 2) return null;
      return { id, name: text(line.name, 60) || was?.name || '', kind: kindOf(line.kind, LINE_KINDS, was?.kind || 'path'), map, points: path, from, to, time: text(line.time, 60) || was?.time || '', n: was?.n ?? null, page: was?.page ?? null };
    });
  }
  for (const item of Array.isArray(raw?.areas) ? raw.areas.slice(0, 30) : []) {
    upsert(atlas.areas, item, (area, id, was) => (painted.has(was?.map || mapOf(area.map)) ? (was ? { ...was, name: was.name || text(area.name, 60) } : null) : {
      id, name: text(area.name, 60) || was?.name || '', kind: kindOf(area.kind, AREA_KINDS, was?.kind || 'field'),
      map: mapOf(area.map, was?.map),
      x: coord(area.x ?? was?.x), y: coord(area.y ?? was?.y), rx: clamp(num(area.rx, was?.rx || 10), 2, 70), ry: clamp(num(area.ry, was?.ry || 8), 2, 70),
      n: was?.n ?? null, page: was?.page ?? null,
    }));
  }
  spreadOut(atlas);
  // A local map belongs to a place on the region map; a map with no such place hangs off nothing.
  atlas.maps = atlas.maps.filter(map => map.id === 'region' || atlas.places.some(place => place.id === map.id));
  const maps = mapIds();
  for (const list of [atlas.places, atlas.lines, atlas.areas]) for (const item of list) if (!maps.has(item.map)) item.map = 'region';
  // Reveals, page by page.
  const ids = known();
  const pages = Array.from({ length: pageCount }, (_, index) => {
    const row = (Array.isArray(raw?.pages) ? raw.pages : []).find(page => Number(page?.page) === index + 1) || {};
    const here = ids.has(slug(row.here)) ? slug(row.here) : '';
    const reveal = [...new Set([here, ...(Array.isArray(row.reveal) ? row.reveal : []).map(slug)])].filter(id => id && ids.has(id));
    const who = [...new Set((Array.isArray(row.who) ? row.who : []).map(name => text(name, 40)).filter(Boolean))].slice(0, 4);
    return { here, who, reveal };
  });
  // A place or road the page's own words name is shown on that page (the cartographer misses some:
  // "the six-day mule-drop to Kesh" in The Cold Tin chapter 1).
  const namePattern = item => { const core = String(item.name || '').replace(/^the\s+/i, '').trim(); return core.length >= 3 ? new RegExp(`\\b${core.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i') : null; };
  pages.forEach((page, index) => {
    const words = String(texts[index] || '');
    if (!words) return;
    for (const item of [...atlas.places, ...atlas.lines]) {
      const pattern = item.n == null && !page.reveal.includes(item.id) ? namePattern(item) : null;
      if (pattern && pattern.test(words)) page.reveal.push(item.id);
    }
  });
  // A lane between two shown places, and a wood or slope a shown place stands in, are shown with
  // them: the reader has been at both ends, or in it (the cartographer often forgets those).
  pages.forEach((page, index) => {
    const shown = new Set([...atlas.places, ...atlas.lines, ...atlas.areas].filter(item => item.n != null && (item.n < n || item.page <= index)).map(item => item.id).concat(pages.slice(0, index + 1).flatMap(row => row.reveal)));
    for (const item of atlas.lines) if (item.n == null && !page.reveal.includes(item.id) && [item.from, item.to].filter(Boolean).length && [item.from, item.to].filter(Boolean).every(id => shown.has(id)) && [item.from, item.to].includes(page.here)) page.reveal.push(item.id);
    for (const item of atlas.areas) if (item.n == null && !page.reveal.includes(item.id)) {
      const spot = atlas.places.find(place => place.id === page.here && place.map === item.map);
      if (spot && ((spot.x - item.x) / item.rx) ** 2 + ((spot.y - item.y) / item.ry) ** 2 <= 1) page.reveal.push(item.id);
    }
  });
  pages.forEach((page, index) => {
    for (const id of page.reveal) {
      const item = [...atlas.places, ...atlas.lines, ...atlas.areas].find(thing => thing.id === id);
      if (item && item.n == null) { item.n = n; item.page = index; }
      // A building shown on Tarn's own map also puts Tarn on the region map.
      const parent = item && atlas.places.find(place => place.id === item.map);
      if (parent && parent.n == null) { parent.n = n; parent.page = index; }
    }
  });
  return { atlas, pages };
}

// No two places of one map on top of each other: push close pairs apart a little at a time.
function spreadOut(atlas) {
  for (let round = 0; round < 30; round += 1) {
    let moved = false;
    for (const a of atlas.places) for (const b of atlas.places) {
      if (a === b || a.map !== b.map || a.id > b.id) continue;
      const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
      if (d >= 6) continue;
      const push = (6 - d) / 2 + 0.1, ux = d ? dx / d : 1, uy = d ? dy / d : 0;
      a.x = coord(a.x - ux * push); a.y = coord(a.y - uy * push); b.x = coord(b.x + ux * push); b.y = coord(b.y + uy * push);
      moved = true;
    }
    if (!moved) break;
  }
}

// What readers get: only what published pages have shown, each with where it was first shown.
// Nature is on the map from the start; what people built (and named landmarks) only once a page
// shows it (Lorentz 2026-12-13: "don't show any places not yet discovered... not fog of war, but
// nature and mountains and streams, and when a village or city or smaller landmark is discovered,
// it's marked"). Undiscovered nature comes without its name, so it gives nothing away.
export const NATURE_PLACES = ['peak', 'pass'];
export const NATURE_LINES = ['river', 'stream', 'ridge', 'cliff'];
export function publicAtlas(atlas, { upTo = Infinity } = {}) {
  if (!atlas?.places?.length) return null;
  const shown = item => item.n != null && item.n <= upTo;
  const nature = (item, kinds) => !kinds || kinds.includes(item.kind);
  const keep = (item, kinds) => shown(item) || nature(item, kinds);
  const strip = item => (shown(item) ? item : { ...item, name: '', note: '', time: '', n: 0, page: 0 });
  const found = atlas.places.filter(shown);
  if (!found.length) return null;
  // A settlement's own map only once the settlement is found; its land comes with it.
  const maps = atlas.maps.filter(map => map.id === 'region' || found.some(place => place.id === map.id));
  const open = new Set(maps.map(map => map.id));
  const on = item => open.has(item.map);
  return {
    maps: maps.map(({ id, name, km }) => ({ id, name: id === 'region' ? name : found.find(place => place.id === id)?.name || name, km })),
    places: atlas.places.filter(item => on(item) && keep(item, NATURE_PLACES)).map(strip).map(({ id, name, kind, map, x, y, note, n, page }) => ({ id, name, kind, map, x, y, note, n, page })),
    lines: atlas.lines.filter(item => on(item) && keep(item, NATURE_LINES)).map(strip).map(({ id, name, kind, map, points, time, n, page }) => ({ id, name, kind, map, points, time, n, page })),
    areas: atlas.areas.filter(item => on(item) && keep(item, null)).map(strip).map(({ id, name, kind, map, x, y, rx, ry, n, page }) => ({ id, name, kind, map, x, y, rx, ry, n, page })),
  };
}

// The map as the writer reads it: every place, also the ones still under fog, with distances.
const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
const bearing = (from, to) => COMPASS[Math.round(((Math.atan2(to.x - from.x, from.y - to.y) * 180 / Math.PI) + 360) % 360 / 45) % 8];
const distance = (km, a, b) => { const metres = Math.hypot(a.x - b.x, a.y - b.y) / 100 * km * 1000; return metres >= 1500 ? `${Math.round(metres / 100) / 10} km` : `${Math.round(metres / 10) * 10} m`; };
export function atlasBrief(atlas) {
  if (!atlas?.places?.length) return '';
  const out = [];
  for (const map of atlas.maps) {
    const here = atlas.places.filter(place => place.map === map.id);
    if (!here.length) continue;
    const title = map.id === 'region' ? `The region (${map.km} km across)` : `${atlas.places.find(place => place.id === map.id)?.name || map.name} (${map.km < 1.5 ? `${Math.round(map.km * 1000)} m` : `${map.km} km`} across)`;
    out.push(`${title}:`);
    for (const place of here) {
      const near = here.filter(other => other !== place).sort((a, b) => Math.hypot(a.x - place.x, a.y - place.y) - Math.hypot(b.x - place.x, b.y - place.y)).slice(0, 2);
      out.push(`- ${place.name} (${place.kind})${near.length ? `: ${near.map(other => `${distance(map.km, place, other)} ${bearing(other, place)} of ${other.name}`).join(', ')}` : ''}`);
    }
    for (const line of atlas.lines.filter(item => item.map === map.id && (item.from || item.to || item.name))) {
      const ends = [line.from, line.to].map(id => atlas.places.find(place => place.id === id)?.name).filter(Boolean);
      out.push(`- ${line.name || line.kind}${ends.length ? ` (${ends.join(' to ')})` : ''}${line.time ? `, ${line.time}` : ''}`);
    }
  }
  return out.join('\n');
}
