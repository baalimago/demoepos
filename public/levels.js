// The Levels tab of the director's desk: the floor plan of each place (rooms, doors, windows,
// fixed things), and for every panel of a chapter where the camera stood and where everyone
// was, next to the picture that was painted from it. Readers never see any of this.
const NS = 'http://www.w3.org/2000/svg';
const GRID = { w: 12, h: 8 }, CELL = 56, PAD = 26;
const DIRS = { n: [0, -1], ne: [1, -1], e: [1, 0], se: [1, 1], s: [0, 1], sw: [-1, 1], w: [-1, 0], nw: [-1, -1] };
const WORDS = { n: 'north', ne: 'north-east', e: 'east', se: 'south-east', s: 'south', sw: 'south-west', w: 'west', nw: 'north-west', centre: 'middle' };
const COLOURS = ['#ffc857', '#39c0c8', '#ff5a36', '#b5e48c', '#c8a2ff', '#ff9ecd', '#f7f0df', '#9fb3c8'];

function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) if (value != null) node.setAttribute(key, value);
  for (const child of children.flat()) if (child != null) node.append(child);
  return node;
}
// Words near the left or right edge are set from that edge inward, so none are cut off.
const WIDTH = GRID.w * CELL + PAD * 2;
const label = (x, y, words, attrs = {}) => svg('text', { x: x < 90 ? Math.max(4, x - 10) : x > WIDTH - 90 ? Math.min(WIDTH - 4, x + 10) : x, y, 'text-anchor': x < 90 ? 'start' : x > WIDTH - 90 ? 'end' : 'middle', 'font-size': 12, fill: '#f7f0df', ...attrs }, words);

// The same arithmetic as the server (server/level.mjs): an area and a part of it, as a point.
function pointOf(level, areaId, spot) {
  const area = level.areas.find(item => item.id === areaId);
  if (!area) return null;
  const [dx, dy] = DIRS[spot] || [0, 0];
  return { x: area.x + area.w / 2 + dx * Math.max(0, area.w / 2 - 0.6), y: area.y + area.h / 2 + dy * Math.max(0, area.h / 2 - 0.6) };
}
const px = value => PAD + value * CELL;

// One plan as a drawing. With a stage, the camera and everyone's position are drawn on it.
export function drawPlan(level, stage = null) {
  const root = svg('svg', { viewBox: `0 0 ${GRID.w * CELL + PAD * 2} ${GRID.h * CELL + PAD * 2}`, class: 'plan', role: 'img', 'aria-label': `Floor plan of ${level.name}${stage ? ', with the positions of one panel' : ''}` });
  root.append(svg('rect', { x: 0, y: 0, width: GRID.w * CELL + PAD * 2, height: GRID.h * CELL + PAD * 2, fill: '#0b1622' }));
  for (let x = 0; x <= GRID.w; x += 1) root.append(svg('line', { x1: px(x), y1: px(0), x2: px(x), y2: px(GRID.h), stroke: '#1b3047', 'stroke-width': 1 }));
  for (let y = 0; y <= GRID.h; y += 1) root.append(svg('line', { x1: px(0), y1: px(y), x2: px(GRID.w), y2: px(y), stroke: '#1b3047', 'stroke-width': 1 }));
  root.append(label(px(GRID.w / 2), 16, `N ↑   one square is about ${level.cell} m`, { fill: '#9fb3c8', 'font-size': 11 }));
  for (const area of level.areas) {
    const outside = area.kind === 'outside';
    root.append(svg('rect', { x: px(area.x), y: px(area.y), width: area.w * CELL, height: area.h * CELL, fill: outside ? '#12263a' : '#23405c', stroke: outside ? '#4b6a88' : '#f7f0df', 'stroke-width': outside ? 1.5 : 3, 'stroke-dasharray': outside ? '6 5' : null }));
    if (area.view && DIRS[area.view]) {
      // The camera side: a small eye on the wall the camera stands at, looking in.
      const [vx, vy] = DIRS[area.view], ex = px(area.x + area.w / 2 - vx * (area.w / 2 - 0.22)), ey = px(area.y + area.h / 2 - vy * (area.h / 2 - 0.22));
      root.append(svg('path', { d: `M${ex - vy * 7 - vx * 5} ${ey + vx * 7 - vy * 5} L${ex + vx * 8} ${ey + vy * 8} L${ex + vy * 7 - vx * 5} ${ey - vx * 7 - vy * 5} Z`, fill: 'rgba(247,240,223,.55)' }, svg('title', {}, `In ${area.name} the camera always looks ${WORDS[area.view]}`)));
    }
    root.append(label(px(area.x + area.w / 2), px(area.y) + 16, area.name, { 'font-weight': 700, fill: outside ? '#9fb3c8' : '#f7f0df' }));
  }
  for (const thing of level.things || []) {
    const at = pointOf(level, thing.area, thing.spot);
    if (!at) continue;
    root.append(svg('rect', { x: px(at.x) - 7, y: px(at.y) - 7, width: 14, height: 14, fill: '#6f859b', stroke: '#0b1622' }), label(px(at.x), px(at.y) + 21, thing.name, { fill: '#9fb3c8', 'font-size': 11 }));
  }
  for (const mark of level.marks || []) {
    const at = pointOf(level, mark.area, mark.spot);
    if (!at) continue;
    root.append(svg('path', { d: `M${px(at.x) - 7} ${px(at.y) - 7}l14 14m0 -14l-14 14`, stroke: '#ff7b72', 'stroke-width': 3 }), label(px(at.x), px(at.y) + 36, `${mark.what} (ch. ${mark.n})`, { fill: '#ff7b72', 'font-size': 11 }));
  }
  for (const exit of level.exits) {
    if (!exit.at) continue;
    const across = exit.side === 'n' || exit.side === 's', half = 0.32 * CELL, x = px(exit.at.x), y = px(exit.at.y);
    const window = exit.kind === 'window';
    root.append(svg('line', { x1: across ? x - half : x, y1: across ? y : y - half, x2: across ? x + half : x, y2: across ? y : y + half, stroke: window ? '#39c0c8' : exit.passable ? '#ffc857' : '#9fb3c8', 'stroke-width': window ? 5 : 9, 'stroke-linecap': 'butt' }));
    root.append(label(x, y + (exit.side === 's' ? -9 : 20), `${exit.name}${exit.b ? '' : ` → ${exit.to || 'off the plan'}`}`, { fill: window ? '#39c0c8' : '#ffc857', 'font-size': 11 }));
  }
  if (stage) {
    const eye = stage.camera ? pointOf(level, stage.camera.area, stage.camera.spot) : null, [fx, fy] = DIRS[stage.camera?.facing] || [0, -1];
    if (eye) {
      const angle = Math.atan2(fy, fx), reach = 3.2 * CELL, spread = 62 * Math.PI / 180;
      const tip = offset => `${px(eye.x) + Math.cos(angle + offset) * reach} ${px(eye.y) + Math.sin(angle + offset) * reach}`;
      root.append(svg('path', { d: `M${px(eye.x)} ${px(eye.y)} L${tip(-spread)} A${reach} ${reach} 0 0 1 ${tip(spread)} Z`, fill: 'rgba(255,255,255,.13)', stroke: 'rgba(255,255,255,.5)', 'stroke-dasharray': '4 4' }));
      root.append(svg('rect', { x: px(eye.x) - 8, y: px(eye.y) - 6, width: 16, height: 12, rx: 2, fill: '#f7f0df', stroke: '#0b1622' }), label(px(eye.x), px(eye.y) + 20, 'camera', { 'font-size': 11 }));
    }
    const taken = new Map();
    (stage.who || []).forEach((one, index) => {
      const at = pointOf(level, one.area, one.spot);
      if (!at) return;
      // Several people on one spot stand in a small ring, so each can be told apart.
      const key = `${one.area}|${one.spot}`, nth = taken.get(key) || 0;
      taken.set(key, nth + 1);
      const x = px(at.x) + (nth ? Math.cos(nth * 2.1) * 20 : 0), y = px(at.y) + (nth ? Math.sin(nth * 2.1) * 20 : 0), colour = COLOURS[index % COLOURS.length];
      if (one.facing && DIRS[one.facing]) { const [gx, gy] = DIRS[one.facing], len = Math.hypot(gx, gy); root.append(svg('line', { x1: x, y1: y, x2: x + gx / len * 20, y2: y + gy / len * 20, stroke: colour, 'stroke-width': 3 })); }
      root.append(svg('circle', { cx: x, cy: y, r: 9, fill: colour, stroke: '#0b1622', 'stroke-width': 2 }), label(x, y - 13, one.name, { fill: colour, 'font-weight': 700, 'font-size': 12, stroke: '#0b1622', 'stroke-width': 3, 'paint-order': 'stroke' }));
    });
  }
  return root;
}

export function createLevels({ h, act, mark }) {
  let chosen = null, panel = 0, editing = null;
  const redraw = () => window.dispatchEvent(new Event('desk-redraw'));

  function chapterCard(S) {
    const staged = S.chapters.filter(chapter => chapter.level && chapter.script).reverse();
    if (!staged.length) return h('section', { class: 'card' }, h('h2', {}, 'Staging, panel by panel'), h('p', { class: 'muted' }, 'No chapter has been written from a floor plan yet. The next chapter will be: the level designer draws the place first, the writer moves people through its doors, and the painter gets each panel\'s positions from it.'));
    const chapter = staged.find(item => item.n === chosen) || staged[0];
    const index = Math.min(panel, chapter.script.panels.length - 1), shown = chapter.script.panels[index];
    const told = chapter.staging?.[index] || [];
    return h('section', { class: 'card' },
      h('h2', {}, 'Staging, panel by panel'),
      h('p', { class: 'muted' }, 'Where the camera stood and where everyone was in each panel, on the plan the chapter was written from. The painter was given these positions in words, worked out from the plan.'),
      h('div', { class: 'row' },
        h('select', { 'aria-label': 'Chapter', onchange: event => { chosen = Number(event.target.value); panel = 0; redraw(); } }, staged.map(item => h('option', { value: String(item.n), selected: item.n === chapter.n }, `Chapter ${item.n}: ${item.script.title}`))),
        chapter.script.panels.map((_, at) => h('button', { type: 'button', class: at === index ? 'tab on' : 'tab', 'aria-pressed': String(at === index), onclick: () => { panel = at; redraw(); } }, `Panel ${at + 1}`))),
      h('div', { class: 'level-view' },
        h('div', {}, shown.stage ? drawPlan(chapter.level, shown.stage) : drawPlan(chapter.level), !shown.stage && h('p', { class: 'muted' }, 'This panel has no usable staging; it was painted from its description alone.')),
        h('div', {},
          chapter.images[index] && h('img', { class: 'art', src: chapter.images[index], alt: `Panel ${index + 1} as painted`, loading: 'lazy' }),
          h('p', {}, shown.picture),
          shown.caption && h('p', { class: 'muted' }, `Caption: ${shown.caption}`),
          told.length ? h('details', { class: 'words', open: true }, h('summary', {}, 'What the painter was told about positions'), h('ul', { class: 'told' }, told.slice(1).map(line => h('li', {}, line.replace(/^- /, ''))))) : null,
          (chapter.script.changes || []).length ? h('p', { class: 'muted' }, `Left behind by this chapter: ${chapter.script.changes.map(change => change.what).join('; ')}.`) : null)));
  }

  function planCard(S, level) {
    const inUse = S.scene?.level === level.id;
    const plain = JSON.stringify({ name: level.name, summary: level.summary, cell: level.cell, areas: level.areas, exits: level.exits.map(({ at, ...exit }) => exit), things: level.things, marks: level.marks }, null, 2);
    return h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, level.name), h('span', { class: inUse ? 'chip ok' : 'chip' }, inUse ? 'in use now' : `drawn for chapter ${level.madeIn ?? '?'}`)),
      h('p', { class: 'muted' }, level.summary),
      h('div', { class: 'level-view' },
        h('div', {}, drawPlan(level, inUse ? { camera: null, who: S.scene.who } : null), inUse && h('p', { class: 'muted' }, `The dots are where everyone stood when chapter ${S.scene.n} ended; the next chapter starts from there.`)),
        h('div', {},
          h('h3', {}, 'Areas'),
          h('ul', { class: 'told' }, level.areas.map(area => h('li', {}, h('strong', {}, area.name), ` (${area.kind === 'outside' ? 'outdoors' : 'indoors'}, ${area.w * level.cell} m by ${area.h * level.cell} m, camera always looks ${WORDS[area.view] || 'north'})`, area.look ? `: ${area.look}` : ''))),
          h('h3', {}, 'Ways through'),
          h('ul', { class: 'told' }, level.exits.map(exit => h('li', {}, h('strong', {}, exit.name), ` (${exit.kind}${exit.passable ? '' : ', cannot be walked through'}): ${exit.a} ${exit.b ? `to ${exit.b}` : `to ${exit.to || 'off the plan'}, ${WORDS[exit.side]} side`}`, exit.look ? `. ${exit.look}` : ''))),
          (level.marks || []).length ? [h('h3', {}, 'Changed by the story'), h('ul', { class: 'told' }, level.marks.map(item => h('li', {}, `Chapter ${item.n}: ${item.what} (${WORDS[item.spot]} of ${item.area})`)))] : null)),
      h('details', { class: 'words', open: editing === level.id, ontoggle: event => { editing = event.target.open ? level.id : editing === level.id ? null : editing; } },
        h('summary', {}, 'Redraw this plan by hand'),
        h('p', { class: 'muted' }, `Areas are rectangles on a grid ${GRID.w} wide and ${GRID.h} deep (x, y, w, h in squares, north at the top) and must not overlap. A way through joins two areas that share a wall, or leads off the plan with "b": null and a "side". The next chapter is written from what you save.`),
        (() => {
          const box = h('textarea', { rows: 16, spellcheck: false, class: 'mono', value: plain, oninput: mark, 'aria-label': `The plan of ${level.name} as JSON` });
          return [box, h('div', { class: 'row' }, h('button', { type: 'button', class: 'primary', onclick: () => { let parsed; try { parsed = JSON.parse(box.value); } catch (error) { window.alert(`That is not valid JSON: ${error.message}`); return; } act('level', { id: level.id, level: parsed }, 'Plan saved.'); } }, 'Save plan'))];
        })()));
  }

  return {
    show(S) {
      const levels = [...(S.levels || [])].sort((a, b) => (S.scene?.level === b.id) - (S.scene?.level === a.id) || (b.madeIn || 0) - (a.madeIn || 0));
      // A chapter held for review has its plan on the chapter only; show that one too.
      for (const chapter of S.chapters) if (chapter.level && !levels.some(level => level.id === chapter.level.id)) levels.unshift(chapter.level);
      return [
        h('section', { class: 'card' }, h('h2', {}, 'Levels'), h('p', {}, 'Before a chapter is written, the level designer draws the place it happens in as a floor plan, the way a game master draws a battle map: rooms, doors, windows and what stands where. The writer has to move people through its doors, code checks that nobody jumps through a wall, and the painter is told from the plan who is in front, who is behind and which door is on the far wall. Readers never see the plan.')),
        chapterCard(S),
        ...levels.map(level => planCard(S, level)),
      ];
    },
  };
}
