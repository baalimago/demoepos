// The world map as paintings (Lorentz 2026-12-13: the drawn SVG map "looks kind of awful... can we
// not have this rendered as an image... one image and then use the XY coordinates to map out
// different places... like sprites in games, one big render for different icons, and smaller
// cutouts from it"). Each map's land is painted once: the painter is given a colour layout drawn
// here from the map's own coordinates, so a stream on the painting runs where the map says it
// does and a place marked at x, y sits on the right ground. The icons for places are one painted
// sheet of 16 cut apart. Pure functions; the engine paints and stores.
import encode from './vendor/jpeg-encoder.cjs';

// Which icon a kind of place uses: 16 cells of one painted sheet, in this order.
export const ICONS = [
  ['city', 'a walled city with towers and many roofs'],
  ['village', 'a small village: a handful of cottages around a lane'],
  ['house', 'a single small cottage'],
  ['workshop', 'a workshop with a smoking chimney and a lean-to'],
  ['shop', 'a trading house with a hanging sign and barrels by the door'],
  ['farm', 'a farmstead with a fenced animal pen'],
  ['shrine', 'a small shrine of standing stones'],
  ['tower', 'a stone watchtower'],
  ['ruin', 'a crumbled ruin of broken walls'],
  ['mine', 'a mine entrance in a hillside with timber props'],
  ['camp', 'a camp: a tent and a small fire'],
  ['bridge', 'a small stone bridge'],
  ['well', 'a stone well'],
  ['gate', 'a gate between two posts in a wall'],
  ['dock', 'a wooden jetty with a moored boat'],
  ['spot', 'a small cairn of stacked stones marking a spot'],
];
export const ICON_OF = {
  city: 'city', town: 'village', village: 'village', house: 'house', hut: 'house', hall: 'shop', inn: 'shop', shop: 'shop', workshop: 'workshop', mill: 'workshop',
  farm: 'farm', pen: 'farm', shrine: 'shrine', tower: 'tower', ruin: 'ruin', mine: 'mine', quarry: 'mine', cave: 'mine', camp: 'camp', bridge: 'bridge', ford: 'bridge',
  spring: 'well', well: 'well', gate: 'gate', dock: 'dock', landmark: 'spot', spot: 'spot', peak: 'spot', pass: 'spot',
};

// The land is painted; what people built (lanes, roads, walls) is drawn on top by the reader.
export const LAND_LINES = ['river', 'stream', 'ridge', 'cliff'];
const COLOUR = {
  mountains: [138, 127, 114], snow: [250, 250, 250], forest: [52, 112, 50], water: [52, 104, 186], scree: [178, 174, 166], rock: [120, 116, 108],
  field: [220, 200, 100], pasture: [150, 196, 100], marsh: [104, 140, 104], town: [205, 175, 135], yard: [205, 175, 135],
};
const LINE = { river: [[38, 92, 210], 2.0], stream: [[62, 126, 226], 0.9], ridge: [[92, 72, 56], 0.7], cliff: [[58, 46, 36], 0.8] };

// The land of one map, as a fingerprint: a map is painted again only if its land changed.
export const landOf = (atlas, mapId) => JSON.stringify([
  atlas.areas.filter(item => item.map === mapId).map(item => [item.kind, item.x, item.y, item.rx, item.ry]),
  atlas.lines.filter(item => item.map === mapId && LAND_LINES.includes(item.kind)).map(item => [item.kind, item.points]),
]);

// The colour layout the painter follows: a square JPEG, beige open ground, flat colour for the land.
export function layoutPicture(atlas, mapId, size = 768) {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i += 1) data.set([236, 226, 200, 255], i * 4);
  const px = v => (v / 100) * size;
  const dot = (cx, cy, r, colour) => {
    for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(size - 1, Math.ceil(cy + r)); y += 1) {
      for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(size - 1, Math.ceil(cx + r)); x += 1) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) data.set([...colour, 255], (y * size + x) * 4);
    }
  };
  const order = ['field', 'pasture', 'town', 'yard', 'marsh', 'scree', 'rock', 'forest', 'mountains', 'snow', 'water'];
  const areas = atlas.areas.filter(item => item.map === mapId).sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  for (const area of areas) {
    const colour = COLOUR[area.kind] || COLOUR.field, cx = px(area.x), cy = px(area.y), rx = px(area.rx), ry = px(area.ry);
    for (let y = Math.max(0, Math.floor(cy - ry)); y <= Math.min(size - 1, Math.ceil(cy + ry)); y += 1) {
      for (let x = Math.max(0, Math.floor(cx - rx)); x <= Math.min(size - 1, Math.ceil(cx + rx)); x += 1) if (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1) data.set([...colour, 255], (y * size + x) * 4);
    }
  }
  for (const line of atlas.lines.filter(item => item.map === mapId && LAND_LINES.includes(item.kind))) {
    const [colour, width] = LINE[line.kind];
    const points = smooth(line.points);
    for (let i = 0; i < points.length - 1; i += 1) {
      const [x0, y0] = points[i], [x1, y1] = points[i + 1], steps = Math.max(1, Math.ceil(Math.hypot(px(x1 - x0), px(y1 - y0)) / 2));
      for (let k = 0; k <= steps; k += 1) dot(px(x0 + (x1 - x0) * k / steps), px(y0 + (y1 - y0) * k / steps), px(width) / 2, colour);
    }
  }
  return Buffer.from(encode({ data, width: size, height: size }, 90).data);
}

// Catmull-Rom through the points, sampled, so a river bends as the reader's map would draw it.
function smooth(points) {
  if (points.length < 3) return points;
  const out = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i - 1] || points[i], p1 = points[i], p2 = points[i + 1], p3 = points[i + 2] || p2;
    for (let t = 0; t < 1; t += 0.1) {
      const t2 = t * t, t3 = t2 * t;
      out.push([0, 1].map(k => 0.5 * ((2 * p1[k]) + (-p0[k] + p2[k]) * t + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2 + (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3)));
    }
  }
  out.push(points.at(-1));
  return out;
}

const MAP_LOOK = 'A hand-painted illustrated map, like the endpaper map of a literary fantasy novel: ink linework with soft watercolour washes on warm paper, mountains drawn as small shaded peaks seen from the side, woods as clusters of little trees, water with fine ripple lines.';
export function mapPrompt({ atlas, mapId, setting = '', look = '' }) {
  const map = atlas.maps.find(item => item.id === mapId);
  const across = map.km >= 1.5 ? `about ${Math.round(map.km)} km` : `about ${Math.round(map.km * 1000)} m`;
  const what = mapId === 'region' ? 'the country around the story\'s home' : `the land in and around ${atlas.places.find(place => place.id === mapId)?.name || 'a settlement'}`;
  return [
    `A square painted map, seen from straight above, of ${what}, ${across} across.`,
    `Style: ${MAP_LOOK}${look ? ` Keep to the story's art style where it fits: ${look}` : ''}`,
    setting ? `The world: ${setting.slice(0, 500)}` : '',
    'The reference picture is a colour LAYOUT of this map. Paint exactly that land, every part where the layout puts it and at its size, so markers placed later by position land on the right ground. The layout\'s shapes are rough blobs: give them natural, irregular edges, but keep their place and size.',
    '- grey-brown: mountains (a range of small peaks); white: snow; dark green: woods; light grey: scree and loose stone; darker grey: bare rock; yellow: fields; light green: pasture; muted green: marsh; tan: trodden ground;',
    '- blue: water (lakes, pools); blue lines: rivers and streams following exactly those courses, wider where the line is wider; dark brown lines: ridges and cliffs.',
    '- the beige is open ground: paint it as the plain land of this world (grass, heath, stony earth), quiet enough for small markers to stand on.',
    'Draw NO buildings, villages, roads, paths, bridges, people or animals. No text, no letters, no labels, no compass rose, no scale bar, no border or frame, no title cartouche. The land fills the square edge to edge.',
  ].filter(Boolean).join('\n');
}

export function iconSheetPrompt({ look = '' } = {}) {
  return [
    'One sheet of 16 small map symbols for an illustrated story map, in a 4 by 4 grid. Each symbol is drawn small and centred in its own square cell, with wide plain white space around it and between the cells; the whole background is pure white (#FFFFFF), with no frames, no grid lines, no ground patches and no shadows on the background.',
    `Style: hand-inked line art with soft watercolour washes, seen from a three-quarter view from above, like the little buildings on a fantasy novel's map.${look ? ` Match this art style: ${look}` : ''}`,
    'In order, left to right, top to bottom:',
    ...ICONS.map(([, what], index) => `${index + 1}. ${what}`),
    'No text, no letters, no numbers, no labels anywhere.',
  ].join('\n');
}
