// Novel mode on the live loop, against a stub OpenRouter: the director founds a prose-first story,
// chapter 1 is written as prose with described (unpainted) panels and three questions, a vote
// closes the poll and chapter 2 is written from it.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from '../server/vendor/bcryptjs.mjs';
import { startStub } from './stub-openrouter.mjs';
import { startDatabase } from './pg.mjs';

const database = await startDatabase();
const stub = await startStub();
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-novel-'));
const KEY = 'correct-horse-battery';
Object.assign(process.env, {
  DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60', POLL_STYLE: 'questions', FOUNDING_OPTIONS: 'fixed', HERO_PICKS: 'off',
  AUTH_JSON: JSON.stringify({ users: [{ name: 'tester', hash: bcrypt.hashSync(KEY, 4), role: 'owner' }] }),
});
const { createServer } = await import('../server/server.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let cookie = '';
async function call(path, body) {
  const response = await fetch(base + path, body === undefined ? { headers: { cookie } } : { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null), setCookie: response.headers.get('set-cookie') };
}
async function until(check, label) {
  for (let i = 0; i < 400; i += 1) { await fetch(`${base}/api/tick`, { method: 'POST' }); const view = (await call('/api/story')).body; if (check(view)) return view; await sleep(25); }
  throw new Error(`timed out waiting for ${label}`);
}

try {
  const login = await call('/api/admin/login', { name: 'tester', key: KEY });
  cookie = login.setCookie.split(';')[0];
  // Without a founding vote behind it, the story needs its choices given.
  assert.equal((await call('/api/admin/novel/start', {})).status, 400);
  assert.equal((await call('/api/admin/novel/start', { choices: ['The genre: Mystery.', 'The age: medieval.'] })).status, 200);
  const view = await until(v => v.chapters?.length === 1 && v.ballot, 'chapter 1');
  assert.equal(view.story.title, 'The Weighing House');
  assert.match(view.story.concept, /weighs saffron/); // the blurb, not the spoiling premise
  assert.doesNotMatch(JSON.stringify(view.story), /framed/);
  const chapter = view.chapters[0];
  assert.equal(chapter.title, 'The Scale');
  assert.equal(chapter.prose, undefined); // readers get the comic, the prose stays behind it
  assert.equal(chapter.panels.length, 4);
  assert.ok(chapter.panels.every(panel => panel.page));
  // The three pictured pages are cut from ONE painted sheet; the page without a picture has none.
  assert.deepEqual(chapter.panels.map(panel => Boolean(panel.image)), [true, false, true, true]);
  assert.ok(chapter.panels.every(panel => !panel.placeholder));
  // Page 3 is a talk page: its exchange is shown in the picture, with each speaker's side.
  assert.equal(chapter.panels[2].talk, true);
  assert.deepEqual(chapter.panels[2].lines.map(line => line.side), ['left', 'right', 'left']);
  assert.equal(chapter.panels[0].talk, undefined);
  assert.equal(chapter.panels[2].after, 'He walked off without the saffron.'); // what follows the talk, shown after it
  // One cheap look at the sheet gives the pictures their moving effects and running water.
  assert.deepEqual(chapter.panels[0].water, [0.1, 0.6, 0.7, 0.98]);
  assert.equal(chapter.panels[0].fx.kind, 'fog');
  assert.equal(chapter.panels[2].fx.kind, 'rain'); // the talk page is the second picture
  assert.equal(chapter.panels[2].energy, 'tense');
  assert.deepEqual(chapter.panels[2].faces.map(face => face.box), [[0.1, 0.08, 0.3, 0.4], [0.7, 0.1, 0.88, 0.42]]); // sheet fractions turned into the picture's own
  assert.match(chapter.panels[0].caption, /^Ines weighed the saffron/);
  // The index (Lorentz 2026-12-19): obscure things the chapter leans on, objectively explained and
  // marked on the picture. An entry whose word is not on the pages is dropped.
  assert.deepEqual(chapter.index.map(entry => entry.term), ['saffron']);
  assert.equal(chapter.index[0].page, 1);
  assert.match(chapter.index[0].what, /crocus/);
  assert.deepEqual(chapter.panels[0].marks, [{ term: 'saffron', box: [0.2, 0.2, 0.4, 0.4] }]);
  assert.equal(chapter.panels[0].lines[0].text, 'Light by three grains.');
  // The cut checker read the pages against the prose and rewrote page 2, which read the wrong way.
  assert.equal(chapter.panels[1].caption, 'The merchant turned his back and walked away along the pier.');
  const cut = stub.calls.filter(c => /You check the pages of an illustrated book/.test(c.body?.messages?.[0]?.content || ''));
  assert.equal(cut.length, 1);
  assert.equal(cut[0].body.model, 'google/gemini-4-neon');
  assert.equal(stub.calls.find(c => /You turn a chapter of a serial novel/.test(c.body?.messages?.[0]?.content || '')).body.model, 'google/gemini-4-neon');
  assert.equal(view.ballot.questions.length, 3);
  // Two paints: the cast sheet (once per story) and the chapter's grid of pictures.
  const isMap = c => /square painted map|map symbols/.test(c.body?.prompt || '');
  const mapPaints = stub.calls.filter(c => c.path.endsWith('/images') && isMap(c));
  assert.equal(mapPaints.length, 3); // the region, Saltgate, the icon sheet
  assert.equal(mapPaints[0].body.input_references.length, 1); // the colour layout
  const paints = stub.calls.filter(c => c.path.endsWith('/images') && !isMap(c));
  assert.equal(paints.length, 2, JSON.stringify(stub.calls.map(c => c.url || c.path)));
  const grid = paints.at(-1).body;
  assert.match(grid.prompt, /2 by 2 grid/);
  assert.match(grid.prompt, /Top left: The barge at dawn/);
  assert.match(grid.prompt, /Positions: /); // the staging on the floor plan goes to the painter
  const staged = (await call('/api/admin/state')).body.chapters[0];
  assert.equal(staged.level.name, 'The drowned bell tower'); // a prose-first chapter gets its floor plan
  assert.ok(staged.staging[0].length && staged.staging[2].length, 'the pictured pages are staged');
  assert.equal(staged.staging[1].length, 0); // a page without a picture is not
  assert.match(grid.prompt, /Bottom right: A quiet still life/); // the unused fourth cell
  assert.equal(grid.input_references.length, 1); // the cast sheet
  assert.match(grid.prompt, /- Merchant \(not on the cast sheet[^\n]*mustard-yellow coat/); // people off the cast sheet keep one look
  assert.equal(stub.calls.filter(c => /inspect one comic illustration/.test(c.body?.messages?.[0]?.content || '')).length, 0); // no picture check on pages

  // The world map: what the pages showed, page by page; the cellar no page named stays hidden.
  const atlas = view.atlas;
  assert.ok(atlas, 'the reader gets a map');
  assert.match(atlas.art.region, /^\/media\/.+map-region-.+\.jpg$/);
  assert.ok(atlas.art.saltgate);
  assert.deepEqual(atlas.places.map(place => place.id).sort(), ['quay', 'saltgate', 'weighing-house']);
  assert.doesNotMatch(JSON.stringify(view), /Cellar of Debts/);
  assert.equal(atlas.places.find(place => place.id === 'quay').page, 1);
  assert.equal(atlas.places.find(place => place.id === 'saltgate').page, 0); // its building was shown on page 1
  assert.equal(chapter.panels[0].at, 'weighing-house');
  assert.deepEqual(chapter.panels[0].who, ['Ines Var']);
  assert.equal(chapter.panels[1].at, 'quay');
  assert.deepEqual(atlas.lines[0].points, [[40, 60], [70, 80]]); // drawn between the places it joins
  const desk = await call('/api/admin/atlas');
  assert.ok(desk.body.atlas.places.some(place => place.id === 'hidden-cellar' && place.n === null));

  // The panels can be cut again from the same prose while nobody has voted.
  const recut = await call('/api/admin/novel/readapt', {});
  assert.equal(recut.status, 200);
  assert.equal(recut.body.pages, 4);
  assert.equal((await call('/api/story')).body.chapters[0].panels.length, 4);

  // A vote, the poll closes, chapter 2 is written from what was voted.
  assert.equal((await call('/api/vote', { chapter: 1, question: 0, option: 1 })).status, 200);
  await call('/api/admin/generate', {});
  await until(v => v.chapters?.length === 2, 'chapter 2');
  const second = stub.calls.filter(c => /You are the novelist/.test(c.body?.messages?.[0]?.content || '')).at(-1).body.messages[1].content;
  assert.match(second, /WHAT HAPPENS IN THIS CHAPTER/);
  assert.match(second, /Answer 1\.2/);
  assert.match(second, /FORTUNE: /);
  assert.match(second, /THE STORY SO FAR/);
  assert.match(second, /Ines weighs saffron/); // the keeper's memory came along
  // The page cut of chapter 2 is told the look chapter 1 gave the merchant, word for word.
  const cut2 = stub.calls.filter(c => /You turn a chapter of a serial novel/.test(c.body?.messages?.[0]?.content || '')).at(-1).body.messages[1].content;
  // Lorentz 2026-12-19: the first drawing is the character. The look at chapter 1's sheet described
  // the merchant as painted; that replaced the page cut's words, and chapter 2 copies it.
  assert.match(cut2, /PEOPLE ALREADY DRAWN[^]*Merchant: A gaunt man with a red beard in a mustard-yellow coat, as painted\./);
  const listed = await call('/api/admin/novel/people', {});
  assert.equal(listed.body.drawn.Merchant, 1);
  assert.match(listed.body.portraits.Merchant?.src || '', /\/media\/.+person-merchant-.+\.jpg$/); // cut out of his first drawing
  assert.equal((await fetch(new URL(listed.body.portraits.Merchant.src, base))).status, 200);
  const grid2 = stub.calls.filter(c => c.path.endsWith('/images') && /2 by 2 grid/.test(c.body?.prompt || '')).at(-1).body.prompt;
  if (/merchant/i.test(grid2.split('The people')[1] || '')) assert.match(grid2, /Reference picture \d is Merchant as first drawn/);
  const people = await call('/api/admin/novel/people', { people: { Merchant: 'A thin man of fifty in a mustard-yellow coat.', Nobody: '' } });
  assert.equal(people.status, 200);
  assert.equal(people.body.people.Merchant, 'A thin man of fifty in a mustard-yellow coat.');
  assert.doesNotMatch(second, /d20|voted/i);
  assert.match(second, /THE MAP \(readers see it too/);
  assert.match(second, /The Cellar of Debts/); // the writer knows the whole map, fog or not
  const after = (await call('/api/story')).body;
  assert.ok(after.atlas.places.some(place => place.id === 'mill' && place.n === 2));
  assert.equal(after.chapters[1].panels[0].at, 'mill');
  assert.equal(after.chapters[1].index, undefined); // saffron is already in the index: not written twice
  const redraw = await call('/api/admin/novel/atlas', { redraw: true });
  assert.equal(redraw.status, 200, JSON.stringify(redraw.body));
  assert.equal(redraw.body.drawn.length, 2);
  console.log('novel-live: ok');
} finally {
  server.close(); await stub.close?.(); await database.stop?.();
}
process.exit(0);
