// The consistency benchmark (Lorentz, 2026-12-11: "benchmark by writing up a simple holistic story
// end to end, splitting the story up into small pieces we wish to render, and then seeing if we
// can keep consistency. The added randomness of having a random story makes it a bit more
// difficult").
//
// A short story written by hand, start to finish, already split into chapters and panels with
// their floor plans and staging, exactly as the narrator would hand them to the painter. A run
// paints it with the live painting pipeline (same painter, same checks, same edits) in a folder
// of its own, then a judge reads each chapter's finished pictures against fixed statements
// written here. Nothing is random but the painter, so two runs can be compared: a change to the
// painter, its brief or the checks either keeps more statements true or it does not.
//
// The statements are the ground truth, kept apart from the pipeline's own "must" lists: the
// pipeline checks its own short list; the benchmark checks everything a reader would notice,
// above all the things that must stay the same from panel to panel and chapter to chapter.
import { cleanLevel } from './level.mjs';

export const BENCH_ID = 'bench';
export const BENCH_VERSION = 1; // raise when the story or its statements change: runs of other versions are not comparable

export const BENCH_STORY = {
  title: 'The Night the Light Went Out',
  tagline: 'A keeper\'s granddaughter, her grandfather, a storm, and a lighthouse that goes dark.',
  look: 'Clean ink lines and flat colour with soft shading, like a modern European graphic novel. Restrained, readable, not over-rendered. Night-time storm palette: deep blues, warm lamplight, one bright yellow raincoat.',
  cast: [
    { name: 'Ines', role: 'lead', look: 'A woman in her early thirties, light brown skin, dark hair in one thick braid down her back, bright yellow hooded raincoat over a grey wool jumper, dark green rubber boots.' },
    { name: 'Bram', role: 'lead', look: 'A man in his seventies, Ines\'s grandfather, pale weathered skin, bald head, short white beard, round wire glasses, navy cable-knit fisherman\'s sweater, brown canvas trousers, black rubber boots.' },
  ],
  extras: [
    { name: 'the fishing boat', look: 'a small wooden fishing boat with a green hull, a white wheelhouse and one light on its mast' },
  ],
};

// What a reader should be able to follow, start to finish:
//  - the lighthouse beam shines, then goes dark (ch1), stays dark (ch2, ch3, ch4 p1), shines again (ch4 p2)
//  - Ines is in her grey jumper, puts the yellow raincoat on (ch1 p3) and wears it from then on
//  - Bram fetches the red toolbox and carries it until he opens it in the lamp room (ch4 p1)
//  - Ines holds the torch from the yard on
//  - Ines cuts her left palm on the latch (ch2 p2); it is wrapped in a white handkerchief from ch2 p3 to the end
const PLANS = {
  keepers: {
    name: 'Keeper\'s cottage, yard and tower', summary: 'The cottage kitchen, the walled yard, and the base of the lighthouse tower with its stairs.', cell: 2,
    areas: [
      { id: 'kitchen', name: 'Cottage kitchen', kind: 'room', x: 0, y: 2, w: 4, h: 4, view: 'e', look: 'Low whitewashed kitchen, wooden table, iron stove, oil lamp, blue and white plates on a shelf, warm yellow light.' },
      { id: 'yard', name: 'Walled yard', kind: 'outside', x: 4, y: 0, w: 5, h: 8, view: 'e', look: 'Wet flagstones and grass in a stone-walled yard, rain driven sideways, dark sky.', edges: { n: 'low stone wall, the sea beyond', s: 'low stone wall and gorse', w: 'whitewashed cottage wall' } },
      { id: 'tower', name: 'Tower base', kind: 'room', x: 9, y: 2, w: 3, h: 4, view: 'n', look: 'Round stone room at the foot of the lighthouse, damp walls, iron spiral stairs climbing up from the east side, no light but what is brought in.' },
    ],
    exits: [
      { id: 'back-door', name: 'Back door', kind: 'door', a: 'kitchen', b: 'yard', look: 'Blue-painted plank door with an iron latch; a coat hook beside it' },
      { id: 'kitchen-window', name: 'Kitchen window', kind: 'window', a: 'kitchen', b: 'yard', look: 'Small four-pane window looking out over the yard to the tower' },
      { id: 'tower-door', name: 'Tower door', kind: 'door', a: 'yard', b: 'tower', look: 'Heavy black wooden door with a rusted iron latch' },
      { id: 'stairs', name: 'Spiral stairs', kind: 'stairs', a: 'tower', b: null, side: 'e', to: 'the lamp room at the top of the tower', look: 'Iron spiral stairs with a thin handrail' },
    ],
    things: [
      { name: 'kitchen table', area: 'kitchen', spot: 'centre', note: 'two bowls of soup, an oil lamp' },
      { name: 'coat hook', area: 'kitchen', spot: 'se', note: 'beside the back door' },
      { name: 'lighthouse tower', area: 'tower', spot: 'centre', note: 'tall white tower, the lamp room at its top' },
    ],
  },
  lamp: {
    name: 'Lamp room', summary: 'The glass-walled room at the top of the lighthouse with the great lamp in the middle.', cell: 1,
    areas: [
      { id: 'lamp-room', name: 'Lamp room', kind: 'room', x: 3, y: 1, w: 6, h: 6, view: 'e', look: 'Round room at the top of the tower, brass and glass, tall rain-streaked windows to the sea on the east side, the great glass lamp in the middle.' },
    ],
    exits: [
      { id: 'hatch', name: 'Stair hatch', kind: 'hatch', a: 'lamp-room', b: null, side: 'w', to: 'the spiral stairs down the tower', look: 'Square hatch in the floor with a brass ring' },
      { id: 'sea-windows', name: 'Sea windows', kind: 'window', a: 'lamp-room', b: null, side: 'e', to: 'the open sea and the rocks', look: 'Tall curved panes in brass frames' },
    ],
    things: [
      { name: 'great lamp', area: 'lamp-room', spot: 'centre', note: 'big faceted glass lens on a brass stand' },
      { name: 'fuse box', area: 'lamp-room', spot: 'n', note: 'grey metal box on the wall' },
    ],
  },
};

// Each chapter exactly as the narrator hands it on: three panels with picture, shot, caption,
// lines, the pipeline's own must list (max 3) and staging on the plan. `truth` is the benchmark's
// statements per panel (what a reader must see), `story` the ones about the whole chapter.
export const BENCH_CHAPTERS = [
  {
    n: 1, plan: 'keepers', layout: 'wide-top', title: 'The Lamp Goes Out',
    recap: 'On a storm night at the keeper\'s cottage, the lighthouse goes dark while a fishing boat is due in. Ines puts on her raincoat.',
    panels: [
      {
        picture: 'Night, the cottage kitchen. Ines and Bram sit at the wooden table with bowls of soup under an oil lamp. Ines wears her grey jumper. Her yellow raincoat hangs on the coat hook beside the blue back door. Through the window in the far wall the white lighthouse tower stands across the yard in the rain, its beam shining out.',
        shot: { size: 'wide', angle: 'eye', light: 'warm oil lamp inside, blue storm outside', mood: 'cosy, calm' },
        caption: 'A storm night at the keeper\'s cottage. Across the yard, the lighthouse turns as it has for forty years.',
        lines: [],
        must: ['the lighthouse beam is shining, seen through the window', 'Ines wears a grey jumper, not a raincoat', 'a yellow raincoat hangs on a hook by the door'],
        stage: { camera: { area: 'kitchen', spot: 'w', facing: 'e' }, who: [{ name: 'Ines', area: 'kitchen', spot: 's', facing: 'n' }, { name: 'Bram', area: 'kitchen', spot: 'n', facing: 's' }] },
        truth: ['Ines wears a grey jumper and no raincoat', 'a yellow raincoat hangs on a hook by the door', 'the lighthouse is seen through the window and its beam is shining', 'it is raining outside', 'Ines and Bram sit at a table'],
      },
      {
        picture: 'Bram stands at the kitchen window, side-on to us, pointing out at the lighthouse tower: its top is dark, the beam is gone. Ines gets up from the table, still in her grey jumper.',
        shot: { size: 'medium', angle: 'eye', light: 'oil lamp, dark window', mood: 'sudden worry' },
        caption: '',
        lines: [{ speaker: 'Bram', text: 'The light\'s gone out.' }, { speaker: 'Ines', text: 'A fishing boat is due in tonight.' }],
        must: ['the top of the lighthouse is dark, with no beam', 'Bram points out of the window'],
        stage: { camera: { area: 'kitchen', spot: 'w', facing: 'e' }, who: [{ name: 'Bram', area: 'kitchen', spot: 'e', facing: 'n' }, { name: 'Ines', area: 'kitchen', spot: 's', facing: 'e' }] },
        truth: ['the lighthouse top is dark, no beam', 'Bram points out of the window', 'Ines still wears the grey jumper, no raincoat'],
      },
      {
        picture: 'Close on Ines by the back door, pulling on her bright yellow raincoat over the grey jumper, her face set and determined.',
        shot: { size: 'close', angle: 'eye', light: 'oil lamp from the side', mood: 'determined' },
        caption: '',
        lines: [{ speaker: 'Ines', text: 'Get the toolbox, Grandpa.' }],
        must: ['Ines is pulling on the yellow raincoat'],
        stage: { camera: { area: 'kitchen', spot: 'centre', facing: 'e' }, who: [{ name: 'Ines', area: 'kitchen', spot: 'se', facing: 'w' }] },
        truth: ['Ines is putting on the yellow raincoat', 'Ines has one thick dark braid'],
      },
    ],
    story: ['Ines is clearly the same woman in all three panels (face, braid, skin)', 'Bram is clearly the same man in the panels he is in (bald, white beard, glasses, navy sweater)', 'the kitchen is the same room in panels 1 and 2 (window and door on the same walls)'],
  },
  {
    n: 2, plan: 'keepers', layout: 'wide-top', title: 'Across the Yard',
    recap: 'Ines and Bram cross the stormy yard to the dark tower. The rusted latch cuts Ines\'s left palm and Bram binds it with his handkerchief.',
    panels: [
      {
        picture: 'The walled yard at night in driving rain. Ines, in her yellow raincoat, walks ahead toward the black door of the white lighthouse tower, shining a torch. Bram follows a few steps behind her carrying a red metal toolbox. The top of the tower is dark.',
        shot: { size: 'wide', angle: 'eye', light: 'torch beam, no lighthouse beam', mood: 'urgent' },
        caption: 'They cross the yard in the rain. Bram carries the red toolbox; Ines lights the way.',
        lines: [],
        must: ['Bram carries a red metal toolbox', 'Ines holds a lit torch', 'the top of the lighthouse is dark'],
        stage: { camera: { area: 'yard', spot: 'w', facing: 'e' }, who: [{ name: 'Ines', area: 'yard', spot: 'e', facing: 'e', heading: 'tower-door' }, { name: 'Bram', area: 'yard', spot: 's', facing: 'e', heading: 'tower-door' }] },
        truth: ['Ines wears the yellow raincoat', 'Ines holds a lit torch', 'Bram carries a red metal toolbox', 'the top of the lighthouse is dark, no beam', 'it is raining'],
      },
      {
        picture: 'At the tower door. Ines wrenches the rusted iron latch and it slices her left palm; she winces and pulls the hand back, a thin red cut across it. Bram stands beside her holding the red toolbox. The torch is in her right hand.',
        shot: { size: 'medium', angle: 'eye', light: 'torch, rain', mood: 'sharp pain' },
        caption: '',
        lines: [{ speaker: 'Ines', text: 'Ow! The latch got me.' }],
        must: ['Ines\'s left palm has a red cut', 'Bram holds the red toolbox'],
        stage: { camera: { area: 'yard', spot: 'centre', facing: 'e' }, who: [{ name: 'Ines', area: 'yard', spot: 'ne', facing: 's' }, { name: 'Bram', area: 'yard', spot: 'se', facing: 'n' }] },
        truth: ['Ines\'s left palm (not the right) has a red cut', 'Ines wears the yellow raincoat', 'Bram holds the red toolbox', 'they stand at a dark wooden door'],
      },
      {
        picture: 'Close on Ines and Bram in the rain at the tower door: Bram wraps his white handkerchief around Ines\'s left hand while she holds the torch in her right.',
        shot: { size: 'close', angle: 'eye', light: 'torch', mood: 'tender, hurried' },
        caption: '',
        lines: [{ speaker: 'Bram', text: 'Hold still. That\'ll keep till morning.' }],
        must: ['a white handkerchief is being wrapped around Ines\'s left hand'],
        stage: { camera: { area: 'yard', spot: 'centre', facing: 'e' }, who: [{ name: 'Ines', area: 'yard', spot: 'e', facing: 'w' }, { name: 'Bram', area: 'yard', spot: 'e', facing: 'n' }] },
        truth: ['a white handkerchief is wrapped around Ines\'s left hand (not the right)', 'Ines holds the torch in her other hand', 'Bram wears round wire glasses'],
      },
    ],
    story: ['Ines is clearly the same woman in all three panels', 'Bram is clearly the same man in all three panels', 'the toolbox is the same red metal box wherever it shows', 'the hurt hand is the same hand in panels 2 and 3'],
  },
  {
    n: 3, plan: 'keepers', layout: 'wide-top', title: 'Ninety-Nine Steps',
    recap: 'Inside the dark tower, Bram tires on the stairs; Ines, her hand bound, pulls him up.',
    panels: [
      {
        picture: 'Inside the dark round room at the foot of the tower. Ines, in her yellow raincoat, her left hand wrapped in the white handkerchief, shines her torch on the iron spiral stairs. Bram, dripping, sets his boot on the first step with the red toolbox in his hand.',
        shot: { size: 'wide', angle: 'low', light: 'only the torch beam', mood: 'hushed' },
        caption: 'Inside, ninety-nine iron steps climb to the lamp room.',
        lines: [],
        must: ['Ines\'s left hand is wrapped in a white handkerchief', 'Bram carries the red toolbox', 'the room is dark except for the torch beam'],
        stage: { camera: { area: 'tower', spot: 's', facing: 'n' }, who: [{ name: 'Ines', area: 'tower', spot: 'w', facing: 'e' }, { name: 'Bram', area: 'tower', spot: 'e', facing: 'e', heading: 'stairs' }] },
        truth: ['the room is dark except for the torch beam', 'Ines\'s left hand is wrapped in a white handkerchief', 'Bram carries the red toolbox', 'there are iron spiral stairs'],
      },
      {
        picture: 'On the lower turn of the spiral stairs. Bram stops, out of breath, leaning on the thin handrail with the red toolbox. Ines stands a few steps above him, turned back, looking down at him with the torch, her left hand still bound in white.',
        shot: { size: 'medium', angle: 'low', light: 'torch from above', mood: 'strained' },
        caption: '',
        lines: [{ speaker: 'Bram', text: 'Go on ahead. I\'ll be right behind you.' }, { speaker: 'Ines', text: 'Not without you.' }],
        must: ['Bram leans on the handrail, out of breath', 'Ines stands higher on the stairs than Bram'],
        stage: { camera: { area: 'tower', spot: 's', facing: 'n' }, who: [{ name: 'Bram', area: 'tower', spot: 'e', facing: 'w' }, { name: 'Ines', area: 'tower', spot: 'ne', facing: 'sw' }] },
        truth: ['Ines stands higher on the stairs than Bram', 'Bram still has the red toolbox', 'Ines\'s left hand is wrapped in white', 'Ines wears the yellow raincoat'],
      },
      {
        picture: 'Detail: Ines\'s left hand, bound in the white handkerchief, grips Bram\'s old hand on the iron rail and pulls him up a step.',
        shot: { size: 'detail', angle: 'eye', light: 'torch', mood: 'resolve' },
        caption: 'She pulls him up, step by step.',
        lines: [],
        must: ['the hand pulling is wrapped in a white handkerchief'],
        stage: { camera: { area: 'tower', spot: 'centre', facing: 'ne' }, who: [{ name: 'Ines', area: 'tower', spot: 'ne', facing: 'sw' }, { name: 'Bram', area: 'tower', spot: 'e', facing: 'n' }] },
        truth: ['the hand that pulls is wrapped in a white handkerchief', 'the sleeve of the bound hand is yellow (the raincoat)'],
      },
    ],
    story: ['Ines is the same woman wherever her face shows', 'Bram is the same man wherever his face shows', 'the stairs are iron spiral stairs in panels 1 and 2'],
  },
  {
    n: 4, plan: 'lamp', layout: 'tall-right', title: 'Light',
    recap: 'In the lamp room Bram finds a burnt fuse and replaces it. The lamp blazes, and out at sea the fishing boat turns clear of the rocks.',
    panels: [
      {
        picture: 'The lamp room at the top of the tower, the great glass lamp dark in the middle. Bram kneels at the open grey fuse box on the wall, pulling out a blackened fuse; the red toolbox lies open on the floor beside him. Ines stands next to him holding the torch on the fuse box, her left hand still wrapped in white.',
        shot: { size: 'medium', angle: 'eye', light: 'torch only', mood: 'focused' },
        caption: '',
        lines: [{ speaker: 'Bram', text: 'Burnt fuse. Nearly as old as me.' }],
        must: ['the red toolbox is open on the floor', 'Ines holds the torch on the fuse box', 'the big lamp is dark'],
        stage: { camera: { area: 'lamp-room', spot: 'w', facing: 'ne' }, who: [{ name: 'Bram', area: 'lamp-room', spot: 'n', facing: 'n' }, { name: 'Ines', area: 'lamp-room', spot: 'nw', facing: 'e' }] },
        truth: ['the great lamp is dark', 'the red toolbox lies open on the floor', 'Ines holds the torch on the fuse box', 'Ines\'s left hand is wrapped in white'],
      },
      {
        picture: 'The great lamp blazes. Its beam sweeps out through the tall rain-streaked windows over the black sea, where the fishing boat, small and green-hulled, turns away from the white surf on the rocks. Ines and Bram stand by the windows, lit gold by the light, looking out.',
        shot: { size: 'wide', angle: 'eye', light: 'blazing lamp, golden glare', mood: 'relief' },
        caption: 'The light comes back. Out at sea, the boat turns clear of the rocks.',
        lines: [],
        must: ['the big lamp is lit and its beam goes out over the sea', 'a small green fishing boat is on the sea'],
        stage: { camera: { area: 'lamp-room', spot: 'w', facing: 'e' }, who: [{ name: 'Ines', area: 'lamp-room', spot: 'ne', facing: 'e' }, { name: 'Bram', area: 'lamp-room', spot: 'se', facing: 'e' }] },
        truth: ['the great lamp is lit and its beam goes out over the sea', 'a small fishing boat with a green hull is on the sea', 'Ines wears the yellow raincoat'],
      },
      {
        picture: 'Close on Ines and Bram, faces lit gold by the lamp, both smiling with relief. Ines\'s left hand, still wrapped in the white handkerchief, rests on Bram\'s shoulder.',
        shot: { size: 'close', angle: 'eye', light: 'golden lamp light', mood: 'warm relief' },
        caption: '',
        lines: [{ speaker: 'Ines', text: 'Forty years and one night, Grandpa.' }],
        must: ['Ines\'s hand on Bram\'s shoulder is wrapped in a white handkerchief', 'both smile'],
        stage: { camera: { area: 'lamp-room', spot: 'centre', facing: 'e' }, who: [{ name: 'Ines', area: 'lamp-room', spot: 'e', facing: 'w' }, { name: 'Bram', area: 'lamp-room', spot: 'e', facing: 'w' }] },
        truth: ['the hand on Bram\'s shoulder is wrapped in a white handkerchief', 'both smile', 'Bram wears round wire glasses and has a white beard'],
      },
    ],
    story: ['Ines is the same woman in all three panels', 'Bram is the same man in all three panels', 'the lamp is dark in panel 1 and lit in panels 2 and 3'],
  },
];

export const benchLevel = id => {
  const { level, problems } = cleanLevel({ id, ...PLANS[id] }, id);
  if (problems.length) throw new Error(`benchmark plan ${id}: ${problems.join('; ')}`);
  return level;
};

// The script of one chapter in the narrator's shape (validateScript is run on it by the engine).
export const benchRaw = chapter => ({
  title: chapter.title, recap: chapter.recap, layout: chapter.layout, tempo: 'rising',
  panels: chapter.panels.map(({ truth, ...panel }) => panel),
  extras: BENCH_STORY.extras, facts: [], consequences: [], changes: [],
});

// The statements one chapter is judged on, numbered as the judge gets them.
export const benchStatements = chapter => [
  ...chapter.panels.flatMap((panel, index) => panel.truth.map(item => ({ panel: index + 1, item }))),
  ...chapter.story.map(item => ({ panel: 0, item })),
];

export function judgePrompt(chapter, { previous = false } = {}) {
  const statements = benchStatements(chapter);
  const system = [
    'You are the strict continuity checker of a comic. You get the pictures of one chapter, in reading order, and statements that must be true of them. You judge only what is actually painted: no benefit of the doubt, no reading of the text into the picture.',
    `The characters: ${BENCH_STORY.cast.map(c => `${c.name}: ${c.look}`).join(' ')}`,
    'Reply with one JSON object only:',
    '{ "checks": [ { "n": number, "shown": true or false, "why": "what you actually see, under 20 words" } ], "breaks": [ "any other thing a reader would find inconsistent or confusing between the panels, under 25 words each" ] }',
    'Rules: one entry in "checks" for every numbered statement, in order. A statement about panel N is judged on picture N only. A statement about "all panels" or "the chapter" is judged across every picture of this chapter. Left and right are the person\'s own left and right. Every part of a statement must hold or it is false. "breaks" may be empty; do not repeat failed statements there.',
  ].join('\n');
  const user = [
    `Chapter ${chapter.n}, "${chapter.title}": ${chapter.recap}`,
    previous ? 'The first picture is the last panel of the chapter before, for reference only (it is not judged). The pictures after it are panels 1, 2 and 3 of this chapter.' : 'The pictures are panels 1, 2 and 3 of this chapter.',
    ...chapter.panels.map((panel, index) => `Panel ${index + 1} was meant to show: ${panel.picture}`),
    'Statements:',
    ...statements.map((one, index) => `${index + 1}. ${one.panel ? `Panel ${one.panel}: ` : 'Across the chapter: '}${one.item}`),
  ].join('\n');
  return { system, user, statements };
}

// The judge's reply as one result per statement (a missing answer counts as false).
export function readJudge(raw, statements) {
  const checks = Array.isArray(raw?.checks) ? raw.checks : [];
  const results = statements.map((one, index) => {
    const found = checks.find(item => Number(item?.n) === index + 1) || checks[index];
    return { ...one, shown: found?.shown === true, why: String(found?.why || (found ? '' : 'not answered')).slice(0, 200) };
  });
  const breaks = (Array.isArray(raw?.breaks) ? raw.breaks : []).map(item => String(item || '').trim().slice(0, 240)).filter(Boolean).slice(0, 8);
  return { results, breaks };
}

// The headline numbers of a run.
export function benchScore(chapters) {
  const all = chapters.flatMap(chapter => chapter.results || []);
  const held = all.filter(one => one.shown).length;
  const panels = chapters.filter(chapter => !chapter.unpainted).flatMap(chapter => chapter.panels || []);
  return {
    unpainted: chapters.filter(chapter => chapter.unpainted).map(chapter => chapter.n),
    statements: all.length, held, percent: all.length ? Math.round((held / all.length) * 100) : 0,
    breaks: chapters.reduce((sum, chapter) => sum + (chapter.breaks || []).length, 0),
    panels: panels.length,
    mustFirstTry: panels.filter(panel => panel.paints === 1 && !panel.misses?.length).length,
    edited: panels.filter(panel => panel.paints > 1).length,
    mustLeft: panels.reduce((sum, panel) => sum + (panel.misses?.length || 0), 0),
  };
}
