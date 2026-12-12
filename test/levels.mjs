// Floor plans: the checks in code (rooms, doors, moves, what a camera sees), and the whole loop
// against the stand-in models: a plan is drawn before chapter 1 (the first try is refused), the
// writer stages every panel on it, the painter is told the positions, readers see none of it,
// and chapter 2 starts where chapter 1 ended.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from '../server/vendor/bcryptjs.mjs';
import { startStub } from './stub-openrouter.mjs';
import { startDatabase } from './pg.mjs';
import { cleanLevel, cleanStage, checkStaging, levelBrief, stageBrief, hops, viewOf, viewSide, viewSides, facingsFor, leavingOf, designerPrompt } from '../server/level.mjs';

// ---- the checks in code: a diner like the one in "Gnome Alone on Ice", chapter 2 ----------------
const diner = {
  name: 'Pancake diner', summary: 'A roadside diner with the kitchen at the rear and a snowed-in yard behind it.', cell: 2,
  areas: [
    { id: 'dining', name: 'the dining room', kind: 'room', x: 2, y: 3, w: 7, h: 4, view: 'north', look: 'Red vinyl booths and a chequered floor.' },
    { id: 'kitchen', name: 'the kitchen', kind: 'room', x: 4, y: 1, w: 5, h: 2 },
    { id: 'yard', name: 'the back yard', kind: 'outside', x: 2, y: 0, w: 10, h: 1, view: 'e' },
    { id: 'street', name: 'the street', kind: 'outside', x: 0, y: 7, w: 12, h: 1 },
  ],
  exits: [
    { id: 'kitchen-door', name: 'the kitchen swing door', kind: 'door', a: 'dining', b: 'kitchen', look: 'green double swing doors' },
    { id: 'back-door', name: 'the back door', kind: 'door', a: 'kitchen', b: 'yard' },
    { id: 'front-door', name: 'the front door', kind: 'door', a: 'dining', b: 'street' },
    { id: 'front-window', name: 'the front window', kind: 'window', a: 'dining', b: 'street' },
    { id: 'road', name: 'the road north', kind: 'path', a: 'yard', b: null, side: 'north', to: 'the highway' },
  ],
  things: [{ name: 'the counter', area: 'dining', spot: 'north', note: 'long, with stools' }, { name: 'nothing', area: 'cellar' }],
};
const { level, problems } = cleanLevel(diner);
assert.deepEqual(problems, []);
assert.equal(level.id, 'pancake-diner');
assert.deepEqual(level.exits.find(exit => exit.id === 'kitchen-door').at, { x: 6.5, y: 3 }); // the middle of the wall the two rooms share
assert.notEqual(level.exits.find(exit => exit.id === 'front-door').at.x, level.exits.find(exit => exit.id === 'front-window').at.x); // a door and a window in one wall are spread along it
assert.equal(level.exits.find(exit => exit.id === 'front-window').passable, false);
assert.equal(level.things.length, 1); // a thing in a room that does not exist is dropped
assert.equal(hops(level, 'dining', 'yard'), 2); // through the kitchen
assert.equal(hops(level, 'dining', 'street'), 1);
assert.match(levelBrief(level), /"kitchen-door" \(the kitchen swing door; door\) in the north wall of "dining", leading to "kitchen"/);
assert.match(levelBrief(level), /\n {2}\.\.CCCCCCCCCC\n/); // the grid as letters, north at the top

// A plan the designer got wrong is refused with words it can act on.
assert.match(cleanLevel({ ...diner, areas: [...diner.areas, { id: 'store', x: 6, y: 2, w: 2, h: 2 }] }).problems.join(' '), /"kitchen" and "store" overlap/);
assert.match(cleanLevel({ ...diner, exits: [...diner.exits, { id: 'magic', a: 'dining', b: 'yard' }] }).problems.join(' '), /"dining" and "yard", which do not share a wall/);
assert.match(cleanLevel({ ...diner, exits: diner.exits.filter(exit => exit.id !== 'back-door') }).problems.join(' '), /no way leads to "yard"/);
assert.match(cleanLevel({ ...diner, areas: [{ id: 'huge', x: 5, y: 0, w: 9, h: 2 }] }).problems.join(' '), /fit the grid/);

// Staging: the escape of chapter 2, told on the plan.
const heroes = ['Marisol Vega', 'Trundle'];
const notes = [];
const stage = raw => cleanStage(raw, level, notes);
const spill = stage({ camera: { area: 'dining', spot: 's', facing: 'north' }, who: [{ name: 'Marisol Vega', area: 'dining', spot: 'n', facing: 's', heading: 'kitchen-door' }, { name: 'Trundle', area: 'dining', spot: 'n', facing: 'n' }, { name: 'the diner patrons', area: 'dining', spot: 's', facing: 'n' }, { name: 'the soup spill', area: 'dining', spot: 'centre' }] });
const kitchen = stage({ camera: { area: 'kitchen', spot: 'e', facing: 'w' }, who: [{ name: 'Marisol', area: 'kitchen', spot: 'Center', facing: 'north', heading: 'back-door' }, { name: 'Trundle', area: 'kitchen', spot: 'n' }] });
const yard = stage({ camera: { area: 'yard', spot: 'w', facing: 'e' }, who: [{ name: 'Marisol', area: 'yard', spot: 'centre', facing: 'e' }, { name: 'Trundle', area: 'yard', spot: 'e' }, { name: 'the soup spill', area: 'gone' }] });
assert.deepEqual(notes, []);
const good = checkStaging(level, [spill, kitchen, yard], { heroes, pictures: ['Marisol and Trundle by the counter', 'Marisol and Trundle in the kitchen', 'Marisol and Trundle in the yard'] });
assert.deepEqual(good.problems, []);
assert.deepEqual(good.stages[1].who.map(one => `${one.name}@${one.area}`), ['Marisol@kitchen', 'Trundle@kitchen', 'the diner patrons@dining', 'the soup spill@dining']); // whoever a panel leaves out stays where they were
assert.ok(!good.stages[2].who.some(one => one.name === 'the soup spill')); // "gone" takes something out of the scene

// What went wrong in the real chapter: from the dining room straight to the yard, the kitchen never shown.
const jump = checkStaging(level, [spill, yard, yard], { heroes, pictures: ['', '', ''] });
assert.match(jump.problems.join(' '), /Marisol jumps from "dining" to "yard" \(2 doorways away\)/);
// Through a window, or into a room that is not on the plan.
assert.match(checkStaging(level, [spill, stage({ camera: { area: 'street', spot: 'centre', facing: 'n' }, who: [{ name: 'Trundle', area: 'street', spot: 'centre' }] })], { heroes, pictures: [] }).problems.join(' '), /^$/); // the front door is one doorway
const wrong = [];
cleanStage({ camera: { area: 'dining', spot: 's', facing: 'n' }, who: [{ name: 'Marisol', area: 'cellar' }] }, level, wrong, 'panel 1: ');
assert.match(wrong.join(' '), /panel 1: "Marisol" stands in "cellar", which is not an area of the plan/);
// A hero the picture names must be placed, and the camera must be able to see them.
assert.match(checkStaging(level, [stage({ camera: { area: 'dining', spot: 's', facing: 'n' }, who: [{ name: 'Trundle', area: 'dining', spot: 'n' }] })], { heroes, pictures: ['Marisol pours the soup while Trundle watches.'] }).problems.join(' '), /picture names Marisol Vega, but "stage.who" does not say where/);
assert.match(checkStaging(level, [stage({ camera: { area: 'dining', spot: 'n', facing: 'n' }, who: [{ name: 'Marisol', area: 'dining', spot: 's' }] })], { heroes, pictures: ['Marisol pours the soup.'] }).problems.join(' '), /camera in "dining" looking north cannot see them \(they are behind or beside the camera\)/);
// Where the last chapter ended carries into panel 1 for the heroes only.
const carried = checkStaging(level, [stage({ camera: { area: 'yard', spot: 'w', facing: 'e' }, who: [] })], { heroes, start: [{ name: 'Trundle', area: 'yard', spot: 'e' }, { name: 'the diner patrons', area: 'dining', spot: 's' }], pictures: [''] });
assert.deepEqual(carried.stages[0].who.map(one => one.name), ['Trundle']);

// The camera side: every area is seen from one side only, so a room never comes out mirrored.
// The designer may choose it ("view"); otherwise it is the side with the fewest doors behind it.
assert.deepEqual(['dining', 'kitchen', 'yard', 'street'].map(id => viewSide(level, id)), ['n', 'w', 'e', 'n']);
assert.deepEqual(facingsFor('w'), ['sw', 'w', 'nw']);
assert.match(levelBrief(level), /"kitchen" \(the kitchen; indoors; 10 m west to east, 4 m north to south; camera side: always seen from the east, looking west\)/);
// What happened in the rewritten chapter 2: the kitchen from the east, then from the west.
const turned = stage({ camera: { area: 'kitchen', spot: 'nw', facing: 'e' }, who: [{ name: 'Trundle', area: 'kitchen', spot: 'n' }] });
assert.match(checkStaging(level, [kitchen, turned], { heroes, pictures: [], sizes: ['wide', 'medium'] }).problems.join(' '), /panel 2: in "kitchen" the camera always looks west \(it may turn to south-west or north-west\), or the room comes out mirrored; it looks east here/);
assert.deepEqual(checkStaging(level, [kitchen, turned], { heroes, pictures: [], sizes: ['wide', 'close'] }).problems, []); // a close-up may look back

// What the painter is told, worked out on the grid.
const view = viewOf(level, good.stages[0]);
assert.deepEqual(view.seen.map(one => [one.name, one.depth, one.turned]), [
  ['the soup spill', 'foreground', ''], ['Marisol Vega', 'middle distance', 'facing the camera'], ['Trundle', 'middle distance', 'back to the camera, facing away from it'],
]);
// The patrons stand on the camera's own spot: not in the picture (the old rule called them "foreground").
assert.deepEqual(view.unseen.map(one => one.name), ['the diner patrons']);
// Chapter 4: an alley 2 m deep seen across, with the heroes on the camera's spot. Refused, and the
// narrow alley may be seen along its length instead.
assert.deepEqual(viewSides(level, 'street'), ['n', 'e']);
const onCamera = checkStaging(level, [stage({ camera: { area: 'street', spot: 'ne', facing: 'n' }, who: [{ name: 'Marisol', area: 'street', spot: 'e', facing: 'e' }] })], { heroes, pictures: ['Marisol limps east.'], sizes: ['wide'] });
assert.match(onCamera.problems.join(' '), /cannot see them \(they stand on the camera's own spot/);
// Leaving the plan: who was heading off it, and the designer is told to draw (or reuse) the far side.
const leaving = leavingOf(level, [{ name: 'Marisol', area: 'yard', spot: 'n', heading: 'road' }, { name: 'Trundle', area: 'yard', spot: 'n', heading: 'road' }, { name: 'the cook', area: 'kitchen', heading: 'back-door' }]);
assert.deepEqual(leaving.map(item => [item.exit.id, item.names]), [['road', ['Marisol', 'Trundle']]]);
const toldOut = designerPrompt({ world: ['A frozen world'], heroes: ['Marisol'], current: level, known: [{ ...level, id: 'gas-station', name: 'Gas station', exits: [{ id: 'forecourt-road', name: 'the forecourt road', b: null, to: 'the highway', leads: 'pancake-diner' }] }], leaving });
assert.match(toldOut.user, /ON THEIR WAY OUT: when the last chapter ended, Marisol and Trundle were heading out through "road" \(the road north, toward the highway\)[^]*draw that place, and set "arrive"/);
assert.match(toldOut.user, /"gas-station" \(Gas station[^]*ways off it: "forecourt-road" \(the forecourt road, to the highway, joins plan "pancake-diner"\)/);
assert.match(toldOut.system, /"arrive": \{ "from"/);
const joined = cleanLevel({ ...diner, exits: diner.exits.map(exit => (exit.id === 'road' ? { ...exit, leads: 'gas-station' } : exit)) }).level;
assert.equal(joined.exits.find(exit => exit.id === 'road').leads, 'gas-station');
assert.match(levelBrief(joined), /leading off the plan to the highway \(the plan "gas-station" is on the other side\)/);
assert.match(designerPrompt({ world: [], heroes: [], current: joined, leaving: leavingOf(joined, [{ name: 'Marisol', area: 'yard', heading: 'road' }]) }).user, /which leads to the plan "gas-station": use that plan/);

// A face the picture needs is not turned away from the camera.
assert.match(checkStaging(level, [stage({ camera: { area: 'street', spot: 'w', facing: 'e' }, who: [{ name: 'Marisol', area: 'street', spot: 'e', facing: 'e' }] })], { heroes, pictures: ['Marisol forces a bright smile and waves.'], sizes: ['medium'] }).problems.join(' '), /needs Marisol's face, but Marisol faces east, straight away from the camera/);
assert.deepEqual(checkStaging(level, [stage({ camera: { area: 'street', spot: 'w', facing: 'e' }, who: [{ name: 'Marisol', area: 'street', spot: 'e', facing: 'e' }] })], { heroes, pictures: ['Marisol walks east toward the junction.'], sizes: ['wide'] }).problems, []);
// A medium shot stands near the people it shows (chapter 8: 14 m away).
assert.match(checkStaging(level, [stage({ camera: { area: 'street', spot: 'w', facing: 'e' }, who: [{ name: 'Marisol', area: 'street', spot: 'e', facing: 'e' }] })], { heroes, pictures: ['Marisol walks east toward the junction.'], sizes: ['medium'] }).problems.join(' '), /a medium shot, but the nearest person it shows is 22 m from the camera/);

// A close-up may stand by its subject but must face it.
assert.match(checkStaging(level, [stage({ camera: { area: 'street', spot: 'centre', facing: 'w' }, who: [{ name: 'Marisol', area: 'street', spot: 'e' }] })], { heroes, pictures: ['Marisol drops her phone.'], sizes: ['close'] }).problems.join(' '), /the close shot shows Marisol, but the camera in "street" looks west/);
assert.deepEqual(checkStaging(level, [stage({ camera: { area: 'street', spot: 'centre', facing: 'e' }, who: [{ name: 'Marisol', area: 'street', spot: 'e' }] })], { heroes, pictures: ['Marisol drops her phone.'], sizes: ['close'] }).problems, []);
assert.deepEqual(checkStaging(level, [stage({ camera: { area: 'street', spot: 'w', facing: 'e' }, who: [{ name: 'Marisol', area: 'street', spot: 'e', facing: 'w' }] })], { heroes, pictures: ['Marisol limps east.'], sizes: ['wide'] }).problems, []);
const told = stageBrief(level, good.stages[0]).join('\n');
assert.match(told, /The camera stands in the south part of the dining room and looks north/);
assert.match(told, /Marisol Vega: middle distance, centre of the frame, about 6 m from the camera, facing the camera, moving toward the kitchen swing door/);
assert.match(told, /the kitchen swing door \(door; green double swing doors\)/);
assert.doesNotMatch(told, /front door/); // behind the camera
const fromKitchen = stageBrief(level, good.stages[1]).join('\n');
assert.match(fromKitchen, /- Through the kitchen swing door \(in the [a-z-]+ (side )?wall[^)]*\), on the other side of the wall and NOT in this room: [^\n]*the diner patrons/);
assert.doesNotMatch(fromKitchen, /- the diner patrons:/);
assert.deepEqual(stageBrief(level, good.stages[1], { size: 'medium', picture: 'Marisol shoves the back door.' }).filter(line => line.startsWith('- ')).map(line => line.slice(0, 40)), ['- Marisol: nearest the camera, centre of', '- In the left-hand side wall, running aw', '- In the right-hand side wall, running a']);
assert.match(stageBrief(level, good.stages[2]).join('\n'), /Not in this picture, because it is behind the camera or behind a wall: the diner patrons/);
assert.deepEqual(stageBrief(null, spill), []); // no plan, no staging: the painter's brief is as before

// ---- the whole loop -----------------------------------------------------------------------------
const database = await startDatabase();
const stub = await startStub({ badPlan: true });
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-levels-'));
const KEY = 'correct-horse-battery';
Object.assign(process.env, {
  DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60', POLL_STYLE: 'decision', FOUNDING_OPTIONS: 'fixed', HERO_PICKS: 'off',
  AUTH_JSON: JSON.stringify({ users: [{ name: 'tester', hash: bcrypt.hashSync(KEY, 4), role: 'owner' }] }),
});
const { createServer } = await import('../server/server.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let cookie = '';
async function call(path, body) {
  const response = await fetch(base + path, body === undefined ? { headers: { cookie } } : { method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: base }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}
async function until(check, label) {
  for (let i = 0; i < 400; i += 1) { const state = (await call('/api/admin/state')).body; if (check(state)) return state; await sleep(25); }
  throw new Error(`timed out waiting for ${label}`);
}
const currentOf = state => state.chapters.find(chapter => chapter.n === state.story.current);
const system = pattern => stub.calls.filter(item => pattern.test(item.body.messages?.[0]?.content || ''));

try {
  cookie = (await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'tester', key: KEY }) })).headers.get('set-cookie').split(';')[0];
  await fetch(`${base}/api/tick`, { method: 'POST' });
  let state = await until(s => s.story && currentOf(s)?.state === 'open' && !s.jobRunning, 'chapter 1 poll');

  // The plan: asked for after the course is chosen, refused once in code, then kept.
  const designs = system(/You are the level designer/);
  assert.equal(designs.length, 2);
  assert.match(designs[0].body.messages[1].content, /WHAT HAPPENS IN THE NEXT CHAPTER:\nMara sets the lantern on the thwart/); // the judge's pick
  assert.match(designs[1].body.messages[1].content, /Your previous plan was rejected: areas "water" and "tower" overlap/);
  assert.equal(state.levels.length, 1);
  const plan = state.levels[0];
  assert.deepEqual([plan.id, plan.madeIn, plan.areas.length, plan.exits.length, plan.things.length], ['the-drowned-bell-tower', 1, 2, 3, 1]);

  // The writer got the plan and the staging rules, and its stagings were kept on the script.
  const writes = system(/You are the narrator/);
  assert.match(writes[0].body.messages[0].content, /STAGING ON THE FLOOR PLAN/);
  assert.match(writes[0].body.messages[1].content, /THE PLACE, AS A FLOOR PLAN: "The drowned bell tower"[^]*"tower-door" \(the tower door; door\) in the east wall of "water"[^]*Where everyone was when the last chapter ended:\n- Mara: the middle of the open water[^]*THE COURSE OF THIS CHAPTER/);
  const chapter = currentOf(state);
  assert.equal(chapter.level.id, plan.id);
  assert.deepEqual(chapter.script.panels[0].stage.camera, { area: 'water', spot: 'sw', facing: 'ne' });
  assert.deepEqual(chapter.script.panels[1].stage.camera.facing, 'e'); // "east" is read as e
  assert.deepEqual(chapter.script.panels[1].stage.who.map(one => one.name), ['Mara', 'Odo', 'the shape below']); // carried from panel 1
  assert.deepEqual(chapter.script.panels[2].stage.who.map(one => one.name), ['Mara', 'Odo', 'the shape below']);
  // The sceptical reader reads the plan and each panel's staging too.
  // The shot checker gets each panel's camera facts from the plan, and its rewrite is what gets painted.
  const shot = system(/You are the shot checker/);
  assert.equal(shot.length, 1);
  assert.match(shot[0].body.messages[1].content, /PANEL 1\nCAMERA FACTS:\n- Shot size: wide\. The camera stands in the south-west part of the open water \(outdoors\) and looks north-east[^]*In view: Mara/);
  assert.deepEqual(currentOf(state).script.panels[1].must, ['Mara holds the lantern at arm\'s length, startled.', 'Odo sits beside her, staring at it.']);
  const check = system(/sceptical, practical reader/)[0].body.messages;
  assert.match(check[0].content, /Also check the space, using the floor plan/);
  assert.match(check[1].content, /THE PLACE, AS A FLOOR PLAN[^]*Staging: Camera in the south-west part of the open water, looking north-east\. Mara: the middle of the open water, facing east, heading for "tower-door"/);

  // The painter is told where everyone is, from the plan. A detail shot gets the people only.
  const painted = stub.calls.filter(item => item.path.endsWith('/images') && /One panel of a comic/.test(item.body.prompt));
  // Wide and medium shots get the lean brief: style, characters, what happens, and the plan with
  // the camera marked, read from the picture; no positions in words. The detail shot has no plan
  // and keeps the long brief with its staging words.
  assert.deepEqual(painted.map(item => item.body.input_references.length), [2, 2, 1]);
  assert.match(painted[0].body.prompt, /FLOOR PLAN: attached image number 2 is a floor plan[^]*The black wedge is the camera[^]*Areas: A = the open water; B = the bell tower\.\nNumbered discs: 1 = Mara; 2 = Odo; 3 = the shape below\.[^]*The floor plan wins/);
  assert.doesNotMatch(painted[0].body.prompt, /LAYOUT SKETCH/); // the 3D sketch was removed
  for (const item of painted.slice(0, 2)) assert.doesNotMatch(item.body.prompt, /STAGING\.|Ways through|cutter|m from the camera/);
  assert.match(painted[2].body.prompt, /STAGING\.[^]*The camera stands in the middle of the open water and looks west\.[^\n]*\n- the shape below: nearest the camera/);
  assert.doesNotMatch(painted[2].body.prompt, /FLOOR PLAN|On the walls|At the edge|This place:|Add no door/);
  assert.deepEqual(chapter.staging.map(lines => lines[0].slice(0, 8)), ['STAGING.', 'STAGING.', 'STAGING.']); // the desk shows what the painter was told
  // The desk can look at each panel's plan, and at a level's own plan, as the painter got it.
  const planned = await fetch(`${base}/api/admin/plan.jpg?chapter=1&panel=0`, { headers: { cookie } });
  assert.deepEqual([planned.status, planned.headers.get('content-type')], [200, 'image/jpeg']);
  assert.equal((await fetch(`${base}/api/admin/plan.jpg?level=${plan.id}`, { headers: { cookie } })).status, 200);
  assert.equal((await fetch(`${base}/api/admin/plan.jpg?level=nope`, { headers: { cookie } })).status, 404);
  assert.equal((await fetch(`${base}/api/admin/plan.jpg?level=${plan.id}`)).status, 401);
  assert.equal(state.planCamera, true); // on unless switched off
  const markedFirst = Buffer.from(await planned.arrayBuffer());
  assert.equal((await call('/api/admin/dials', { planCamera: false })).status, 200);
  assert.equal((await call('/api/admin/state')).body.planCamera, false);
  const bare = Buffer.from(await (await fetch(`${base}/api/admin/plan.jpg?chapter=1&panel=0`, { headers: { cookie } })).arrayBuffer());
  assert.notDeepEqual(bare, markedFirst); // without the camera and its field of view
  assert.equal((await call('/api/admin/dials', { planCamera: true })).status, 200);
  // The 3D sketch is gone: no picture for the desk, and an old dial setting is ignored.
  assert.equal((await fetch(`${base}/api/admin/sketch.jpg?chapter=1&panel=0`, { headers: { cookie } })).status >= 400, true);
  assert.equal(state.painterGuide, undefined);
  // A side-by-side trial paints the panel again without touching the chapter's art.
  const artBefore = JSON.stringify((await call('/api/admin/state')).body.chapters.find(item => item.n === 1).images);
  const tried = await call('/api/admin/trial', { chapter: 1, panel: 1, setups: [{}, { model: 'openai/gpt-image-2' }] });
  assert.equal(tried.status, 200, JSON.stringify(tried.body));
  await sleep(50); await until(state => !state.jobRunning, 'the trial');
  const trials = (await call('/api/admin/trials')).body.trials;
  assert.equal(trials.length, 1);
  assert.deepEqual(trials[0].results.map(item => [item.guide, item.failed || false, Boolean(item.file)]), [['plan', false, true], ['plan', false, true]]);
  const trialPaints = stub.calls.filter(item => item.path.endsWith('/images')).slice(-2);
  assert.match(trialPaints[0].body.prompt, /FLOOR PLAN: attached image number 2[^]*The floor plan wins/);
  assert.match(trialPaints[1].body.prompt, /FLOOR PLAN/); // the other painter gets the same plan
  assert.equal(trialPaints[1].body.model, 'openai/gpt-image-2');
  assert.equal(JSON.stringify((await call('/api/admin/state')).body.chapters.find(item => item.n === 1).images), artBefore);
  assert.deepEqual([plan.areas.map(area => area.tag), plan.exits.map(exit => exit.tag), plan.things.map(thing => thing.tag)], [['A', 'B'], ['D1', 'W1', 'P1'], ['T1']]);

  // Where the chapter ended, and what it left behind, are kept for the next one.
  assert.deepEqual(state.scene, { n: 1, level: plan.id, who: [{ name: 'Mara', area: 'water', spot: 'centre' }, { name: 'Odo', area: 'water', spot: 'centre' }, { name: 'the shape below', area: 'water', spot: 'w' }] });
  assert.deepEqual(plan.marks, [{ area: 'water', spot: 'centre', what: 'lamp oil spilled on the water in chapter 1', n: 1, tag: 'X1' }]);

  // Readers get none of it: no plan, no staging, no scene.
  const reader = await (await fetch(`${base}/api/story`)).text();
  for (const word of ['stage', 'camera', 'tower-door', 'levels', 'scene', 'heading', 'lamp oil']) assert.ok(!reader.includes(`"${word}`), `the reader's page data holds "${word}"`);
  assert.equal((await fetch(`${base}/api/admin/state`)).status, 401);
  // The run's record shows the designer's two tries and the staging note.
  const runs = (await call('/api/admin/runs')).body;
  assert.ok(runs.stages.some(item => item.id === 'level' && item.label === 'Level designer'));
  const events = (await call(`/api/admin/run?id=${runs.runs.find(run => run.kind !== 'trial').id}`)).body.events;
  assert.deepEqual(events.filter(event => event.t === 'mark' && /plan/.test(event.why || '')).map(event => event.verdict).slice(0, 2), ['rejected', 'accepted']);
  assert.ok(events.some(event => event.t === 'note' && event.title === 'Staging checked against the floor plan' && event.data.panels.length === 3));

  // The director redraws the plan by hand: checked like the designer's, and the open chapter follows.
  const mine = { ...plan, areas: plan.areas.map(area => (area.id === 'tower' ? { ...area, look: 'A square brick room.' } : area)) };
  assert.equal((await call('/api/admin/level', { id: plan.id, level: { ...mine, areas: [mine.areas[0], { ...mine.areas[1], x: 5 }] } })).status, 409);
  assert.equal((await call('/api/admin/level', { id: 'nope', level: mine })).status, 409);
  const saved = await call('/api/admin/level', { id: plan.id, level: mine });
  assert.equal(saved.status, 200);
  state = (await call('/api/admin/state')).body;
  assert.equal(state.levels[0].areas[1].look, 'A square brick room.');
  assert.equal(state.levels[0].marks.length, 1); // what the story changed stays on the plan
  assert.equal(currentOf(state).level.areas[1].look, 'A square brick room.');

  // Chapter 2 stays in the place: the plan in use goes to the planner and the designer, with the
  // oil spill and where everyone stood; the designer keeps it; nobody is asked to draw it again.
  await call('/api/admin/generate', { option: 0 });
  state = await until(s => s.story.current === 2 && currentOf(s)?.state === 'open' && !s.jobRunning, 'chapter 2 poll');
  const plans = system(/You plan one chapter/);
  assert.match(plans.at(-1).body.messages[1].content, /THE PLACE, AS A FLOOR PLAN[^]*Changed by earlier chapters \(still so\):\n- lamp oil spilled on the water in chapter 1: the middle of the open water\nWhere everyone was when the last chapter ended:\n- Mara: the middle of the open water/);
  const again = system(/You are the level designer/).at(-1).body.messages[1].content;
  assert.match(again, /THE PLAN IN USE:[^]*A square brick room\./);
  assert.match(again, /WHAT THE LAST CHAPTER SHOWED OF THE PLACE[^]*1\. Wide shot: Mara and Odo in a small skiff/);
  assert.equal(state.levels.length, 1);
  assert.equal(currentOf(state).level.id, plan.id);
  assert.equal(state.scene.n, 2);
  assert.deepEqual(state.levels[0].marks.map(item => item.n), [1, 2]);

  // Written again, chapter 2 starts from where chapter 1 ended and its own spill is taken back.
  const rewrite = await call('/api/admin/chapter/rewrite', { note: 'again' });
  assert.equal(rewrite.status, 200);
  state = await until(s => currentOf(s)?.state === 'open' && !s.jobRunning && currentOf(s).script, 'chapter 2 again');
  assert.deepEqual(state.levels[0].marks.map(item => item.n), [1, 2]);
  assert.doesNotMatch(system(/You are the narrator/).at(-1).body.messages[1].content, /spilled on the water in chapter 2/);
  assert.match(system(/You are the narrator/).at(-1).body.messages[1].content, /- When: dusk, day 1\n/); // the state of the world is chapter 1's again
  assert.match(system(/You are the level designer/).at(-1).body.messages[1].content, /THE DIRECTOR'S NOTE FOR THIS CHAPTER[^\n]*\nagain/);
  console.log('ok: levels');
} finally {
  server.close();
  stub.close();
  await database.stop();
  rmSync(dataDir, { recursive: true, force: true });
}
process.exit(0);

// The camera's own outdoor area cannot be "behind" the people it looks at, but the way out of it can lie beyond them (chapter 6, panel 2).
{
  const yardShot = picture => checkStaging(level, [stage({ camera: { area: 'yard', spot: 'w', facing: 'e' }, who: [{ name: 'Marisol', area: 'yard', spot: 'e', facing: 'w' }] })], { heroes, pictures: [picture] }).problems.join(' ');
  assert.match(yardShot('Marisol waves; beyond her lies the snowy yard.'), /puts the yard behind the people/);
  assert.match(yardShot('Marisol waves. The yard gate is behind her.'), /puts the yard behind the people/);
  assert.doesNotMatch(yardShot('Marisol waves; beyond her is the yard gate.'), /behind the people/);
}

// Something driving along a road passes the camera at a distance; it does not come straight at it
// (chapter 8, panel 2: "facing the camera" put the plow head-on at the bus shelter). A heading of
// the area it is already in means along it, not toward it.
{
  const town = cleanLevel({ name: 'Town', cell: 4, areas: [{ id: 'road', name: 'the main road', kind: 'outside', x: 0, y: 0, w: 12, h: 4 }, { id: 'walk', name: 'the south walk', kind: 'outside', x: 0, y: 4, w: 12, h: 2 }], exits: [{ id: 'curb', name: 'the curb gap', kind: 'path', a: 'road', b: 'walk' }] }).level;
  const plowShot = who => stageBrief(town, { camera: { area: 'walk', spot: 'centre', facing: 'ne' }, who: [who] }, { size: 'close', picture: 'The plow.' }).join('\n');
  const passing = plowShot({ name: 'the plow', area: 'road', spot: 'e', facing: 'w', heading: 'road' });
  assert.match(passing, /the plow: [^\n]*travelling toward the left of the frame at an angle, on a line that passes about \d+ m to the right of the camera[^\n]*never coming straight at the camera/);
  assert.doesNotMatch(passing, /moving toward the main road|facing the camera/);
  assert.doesNotMatch(plowShot({ name: 'the plow', area: 'road', spot: 'e', facing: 'w' }), /travelling/); // standing still keeps the plain words
}
