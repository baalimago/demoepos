// The Levels tab of the director's desk: the floor plan of each place as the painter gets it
// (drawn by the server like an architect's plan: walls, door swings, windows, a metre ruler,
// short tags only), with an index beside it saying what every tag is; and for every panel of a
// chapter, the plan with that panel's camera and people marked, next to the picture painted
// from it. Readers never see any of this.
const GRID = { w: 12, h: 8 };
const WORDS = { n: 'north', ne: 'north-east', e: 'east', se: 'south-east', s: 'south', sw: 'south-west', w: 'west', nw: 'north-west', centre: 'middle' };
// The colours of the numbered people on the plan (server/plan-image.mjs, PEOPLE).
const PEOPLE = ['#c2410c', '#0e7490', '#7c3aed', '#15803d', '#be185d', '#1d4ed8', '#a16207', '#475569', '#0f766e', '#9d174d'];
const m = value => (Number.isInteger(value) ? String(value) : value.toFixed(1));

export function createLevels({ h, act, mark }) {
  let chosen = null, panel = 0, editing = null;
  const redraw = () => window.dispatchEvent(new Event('desk-redraw'));
  // The plan picture and its index: what each tag on it stands for, with measurements.
  const tag = (value, extra = '') => h('b', { class: `tag ${extra}` }, value);
  const areaTag = (level, id) => level.areas.find(area => area.id === id)?.tag || id;
  function legend(level, who = []) {
    return h('div', { class: 'legend' },
      who.length ? [h('h3', {}, 'In this panel'), h('ul', {}, who.map((one, index) => h('li', {}, h('b', { class: 'tag person', style: `background:${PEOPLE[index % PEOPLE.length]}` }, String(index + 1)), ` ${one.name}`, h('span', { class: 'muted' }, ` · ${one.area === 'gone' ? 'gone' : `${areaTag(level, one.area)}, ${WORDS[one.spot] || 'middle'}`}${one.facing ? `, faces ${WORDS[one.facing]}` : ''}`))))] : null,
      h('h3', {}, 'Areas'),
      h('ul', {}, level.areas.map(area => h('li', {}, tag(area.tag, area.kind === 'outside' ? 'ground' : ''), ` ${area.name}`, h('span', { class: 'muted' }, ` · ${m(area.w * level.cell)} × ${m(area.h * level.cell)} m, ${area.kind === 'outside' ? 'outdoors' : 'indoors'}, camera looks ${WORDS[area.view] || 'north'}`)))),
      h('h3', {}, 'Doors, windows, paths'),
      h('ul', {}, level.exits.map(exit => h('li', {}, tag(exit.tag, exit.kind === 'window' ? 'window' : ''), ` ${exit.name}`, h('span', { class: 'muted' }, ` · ${areaTag(level, exit.a)} ↔ ${exit.b ? areaTag(level, exit.b) : exit.to || 'off the plan'}${exit.look ? ` · ${exit.look}` : ''}`)))),
      (level.things || []).length ? [h('h3', {}, 'Fixed things'), h('ul', {}, level.things.map(thing => h('li', {}, tag(thing.tag, 'thing'), ` ${thing.name}`, thing.note ? h('span', { class: 'muted' }, ` · ${thing.note}`) : null)))] : null,
      (level.marks || []).length ? [h('h3', {}, 'Changed by the story'), h('ul', {}, level.marks.map(item => h('li', {}, tag(item.tag, 'change'), ` ${item.what}`, h('span', { class: 'muted' }, ` · chapter ${item.n}`))))] : null);
  }
  const planImage = (query, alt) => h('img', { class: 'plan', src: `/api/admin/plan.jpg?${query}&v=${Date.now() >> 14}`, alt });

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
        h('div', {}, planImage(`chapter=${chapter.n}&panel=${index}`, `Floor plan for panel ${index + 1}, with the camera and everyone marked`),
          h('p', { class: 'muted' }, 'The same staging as the camera sees it (the 3D layout sketch the painter gets):'),
          h('img', { class: 'plan', src: `/api/admin/sketch.jpg?chapter=${chapter.n}&panel=${index}&v=${Date.now() >> 14}`, alt: `Layout sketch for panel ${index + 1}`, loading: 'lazy' }), !shown.stage && h('p', { class: 'muted' }, 'This panel has no usable staging; it was painted from its description alone.'), legend(chapter.level, shown.stage?.who || [])),
        h('div', {},
          chapter.images[index] && h('img', { class: 'art', src: chapter.images[index], alt: `Panel ${index + 1} as painted`, loading: 'lazy' }),
          h('p', {}, shown.picture),
          shown.caption && h('p', { class: 'muted' }, `Caption: ${shown.caption}`),
          told.length ? h('details', { class: 'words' }, h('summary', {}, 'What the painter was told about positions, in words'), h('ul', { class: 'told' }, told.slice(1).map(line => h('li', {}, line.replace(/^- /, ''))))) : null,
          (chapter.script.changes || []).length ? h('p', { class: 'muted' }, `Left behind by this chapter: ${chapter.script.changes.map(change => change.what).join('; ')}.`) : null)));
  }

  // Side-by-side trials: one panel painted several ways, none of them replacing the chapter's art.
  let trials = null, loading = false;
  const pick = { chapter: null, panel: 1 };
  function trialsCard(S) {
    if (!trials && !loading) { loading = true; fetch('/api/admin/trials').then(r => r.json()).then(data => { trials = data.trials || []; loading = false; redraw(); }).catch(() => { loading = false; }); }
    const latest = S.chapters.filter(chapter => chapter.level && chapter.script).at(-1);
    if (pick.chapter == null && latest) pick.chapter = latest.n;
    return h('section', { class: 'card' }, h('h2', {}, 'Side-by-side trials'),
      h('p', { class: 'muted' }, 'Paint one panel again with several set-ups (sketch, plan, another painter). The chapter keeps its own pictures; each trial goes through the same picture check. About $0.05 to $0.20 a picture.'),
      latest && h('div', { class: 'row' },
        h('label', {}, 'Chapter ', h('input', { type: 'number', min: 1, value: String(pick.chapter), style: 'width:5em', oninput: event => { pick.chapter = Number(event.target.value); } })),
        h('label', {}, ' Panel ', h('input', { type: 'number', min: 1, max: 3, value: String(pick.panel), style: 'width:4em', oninput: event => { pick.panel = Number(event.target.value); } })),
        h('button', { type: 'button', onclick: () => { trials = null; act('trial', { chapter: pick.chapter, panel: pick.panel, setups: [{ guide: 'plan' }, { guide: 'sketch' }, { guide: 'sketch', model: 'openai/gpt-image-2' }] }, 'Trial started: plan, sketch, and sketch with gpt-image-2.'); } }, 'Paint: plan · sketch · sketch with gpt-image-2')),
      (trials || []).slice(0, 4).map(item => h('div', { class: 'trial' },
        h('h3', {}, `Chapter ${item.chapter}, panel ${item.panel} · ${new Date(item.at).toLocaleString()}`),
        h('div', { style: 'display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:8px' },
          item.current && h('figure', {}, h('img', { src: `${item.media}${item.current}`, alt: 'In the chapter now', style: 'width:100%' }), h('figcaption', {}, 'In the chapter now')),
          item.results.map(result => h('figure', {},
            result.file ? h('img', { src: `${item.media}${result.file}`, alt: result.guide, style: 'width:100%' }) : h('p', { class: 'muted' }, 'Painting failed.'),
            h('figcaption', {}, `${result.guide}${result.model ? ` · ${result.model}` : ''}${result.costUsd != null ? ` · $${Number(result.costUsd).toFixed(3)}` : ''}`,
              result.flaws?.length ? h('ul', { class: 'muted' }, result.flaws.map(flaw => h('li', {}, flaw))) : result.flaws ? h('p', { class: 'muted' }, 'Check: nothing wrong.') : null)))))));
  }

  function planCard(S, level) {
    const inUse = S.scene?.level === level.id;
    const plain = JSON.stringify({ name: level.name, summary: level.summary, cell: level.cell, areas: level.areas, exits: level.exits.map(({ at, ...exit }) => exit), things: level.things, marks: level.marks }, null, 2);
    return h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, level.name), h('span', { class: inUse ? 'chip ok' : 'chip' }, inUse ? 'in use now' : `drawn for chapter ${level.madeIn ?? '?'}`)),
      h('p', { class: 'muted' }, level.summary),
      h('div', { class: 'level-view' },
        h('div', {}, planImage(`level=${encodeURIComponent(level.id)}`, `Floor plan of ${level.name}`), inUse && h('p', { class: 'muted' }, `The numbered discs are where everyone stood when chapter ${S.scene.n} ended; the next chapter starts from there.`)),
        legend(level, inUse ? S.scene.who : [])),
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
        h('section', { class: 'card' }, h('h2', {}, 'Levels'), h('p', {}, 'Before a chapter is written, the level designer draws the place it happens in as a floor plan: rooms, doors, windows and what stands where, in metres. The writer has to move people through its doors and code checks that nobody walks through a wall. The painter gets each panel\'s plan as a reference picture (the one shown here, with everyone marked) together with the index beside it, and is told in words who is in front, who is behind and which door is on which side. Readers never see the plan.')),
        h('section', { class: 'card' }, h('h2', {}, 'The painter\'s plan'),
          h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: Boolean(S.planCamera), onchange: event => act('dials', { planCamera: event.target.checked }, event.target.checked ? 'The camera is marked on the plan from the next picture.' : 'The plan shows the place and the people only, from the next picture.') }), ' Mark the camera and its field of view on the plan the painter gets'),
          h('p', { class: 'muted' }, 'Off: the painter gets the rooms, doors, windows, things and people, and is told in words where the camera stands, so it reads the plan as a map and frames the shot itself. On: the camera and its field of view are drawn on the plan too. Either way the writer still chooses each camera, and each room keeps its camera side.')),
        h('section', { class: 'card' }, h('h2', {}, 'What shows the painter the layout'),
          h('div', { class: 'row' }, ['sketch', 'plan', 'both'].map(value => h('button', { type: 'button', class: (S.painterGuide || 'sketch') === value ? 'tab on' : 'tab', 'aria-pressed': String((S.painterGuide || 'sketch') === value), onclick: () => act('dials', { painterGuide: value }, `From the next picture the painter gets ${value === 'both' ? 'the plan and the 3D sketch' : value === 'plan' ? 'the top-down plan' : 'the 3D sketch'}.`) }, { sketch: '3D sketch from the camera', plan: 'Top-down plan', both: 'Both' }[value]))),
          h('p', { class: 'muted' }, 'The 3D sketch is the staging rendered from the camera at eye height: grey walls, doorways with coloured frames, a coloured mannequin per person. The painter paints over its composition instead of turning a map round in its head. Close-ups and details get neither.')),
        trialsCard(S),
        chapterCard(S),
        ...levels.map(level => planCard(S, level)),
      ];
    },
  };
}
