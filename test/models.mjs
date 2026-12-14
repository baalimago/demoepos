// Swapping models from the desk, the painter's request per image model, PNG pictures, the cost
// report with what became of each call, and view counting. Against a stub OpenRouter that also
// serves a small model catalogue.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from '../server/vendor/bcryptjs.mjs';
import { startStub, png } from './stub-openrouter.mjs';
import { startDatabase } from './pg.mjs';

const database = await startDatabase();
const stub = await startStub({ catalogue: true, anatomy: n => n === 1 }); // the first picture has a third arm, so it is painted again
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-models-'));
const KEY = 'correct-horse-battery';
Object.assign(process.env, {
  DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60', POLL_STYLE: 'decision', FOUNDING_OPTIONS: 'fixed', HERO_PICKS: 'off',
  AUTH_JSON: JSON.stringify({ users: [{ name: 'tester', hash: bcrypt.hashSync(KEY, 4), role: 'owner' }] }),
});
const { createServer } = await import('../server/server.mjs');
const { decodePng, makeVariants } = await import('../server/images.mjs');
const { painterKnobs } = await import('../server/openrouter.mjs');
const { shapeCatalogue, checkChoices } = await import('../server/models.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let cookie = '';
async function call(path, body, headers = {}) {
  const response = await fetch(base + path, body === undefined ? { headers: { cookie, ...headers } }
    : { method: 'POST', headers: { 'content-type': 'application/json', cookie, ...headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}
async function until(check, label) {
  for (let i = 0; i < 400; i += 1) { const state = (await call('/api/admin/state')).body; if (check(state)) return state; await sleep(25); }
  throw new Error(`timed out waiting for ${label}`);
}
const currentOf = state => state.chapters.find(chapter => chapter.n === state.story.current);
const images = () => stub.calls.filter(c => c.path.endsWith('/images'));
const chats = pattern => stub.calls.filter(c => c.path.endsWith('/chat/completions') && pattern.test(c.body.messages?.[0]?.content || ''));

try {
  // PNG pictures are read, cropped and resized like JPEG ones.
  const picture = decodePng(png(2));
  assert.deepEqual([picture.width, picture.height], [640, 360]);
  assert.deepEqual(makeVariants(png(2), 4 / 5).map(v => [v.w, v.h]), [[288, 360]]);
  assert.equal(decodePng(Buffer.from('not a png at all, just some text that is long enough')), null);

  // What each painter is sent: only the knobs its model takes.
  const known = shapeCatalogue({ data: [] }, { data: [
    { id: 'openai/gpt-image-2', supported_parameters: { quality: { values: ['low', 'medium', 'high'] }, output_format: { values: ['png', 'jpeg'] }, output_compression: {}, input_references: { max: 16 } } },
    { id: 'google/gemini-nano-banana-3', supported_parameters: { resolution: { values: ['1K', '2K'] }, input_references: { max: 14 } } },
    { id: 'recraft/recraft-v2', supported_parameters: ['aspect_ratio'] },
  ] });
  const of = id => known.image.find(model => model.id === id);
  assert.deepEqual(painterKnobs('openai/gpt-image-2', of('openai/gpt-image-2')), { quality: 'medium', output_format: 'jpeg', output_compression: 90 });
  assert.deepEqual(painterKnobs('google/gemini-nano-banana-3', of('google/gemini-nano-banana-3')), { resolution: '1K' });
  assert.deepEqual(painterKnobs('recraft/recraft-v2', of('recraft/recraft-v2')), {});
  assert.equal(of('recraft/recraft-v2').references, 0);
  assert.equal(of('google/gemini-nano-banana-3').references, 14);
  // Without the catalogue, only OpenAI's image models get the knobs written for them.
  assert.deepEqual(painterKnobs('openai/gpt-image-2', null), { quality: 'medium', output_format: 'jpeg', output_compression: 90 });
  assert.deepEqual(painterKnobs('someone/new-painter', null), {});
  assert.deepEqual(checkChoices({ text: ' a/b ', judge: '' }, null), { text: 'a/b' }); // unchecked without a catalogue, empty means default
  assert.throws(() => checkChoices({ text: 'no slash' }, null), /not a model id/);

  cookie = (await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'tester', key: KEY }) })).headers.get('set-cookie').split(';')[0];

  // Chapter 1 with the defaults: Nano Banana 3 paints, everything else follows the narrator.
  await fetch(`${base}/api/tick`, { method: 'POST' });
  let state = await until(s => s.story && currentOf(s)?.state === 'open', 'chapter 1 poll');
  // The level designer and the page cut take the mid-price model; the checkers follow the narrator.
  assert.deepEqual(state.models, { text: 'google/gemini-4-neon', plan: 'google/gemini-4-neon', level: 'google/gemini-3.8-flash', edit: 'google/gemini-4-neon', cut: 'google/gemini-3.8-flash', cutcheck: 'google/gemini-4-neon', judge: 'google/gemini-4-neon', check: 'google/gemini-4-neon', vision: 'google/gemini-4-neon', image: 'google/gemini-nano-banana-3', music: 'google/lyria-3-clip-preview' });
  assert.equal(state.modelRoles.list.find(role => role.id === 'level').from, 'default');
  assert.equal(state.modelRoles.list.find(role => role.id === 'judge').from, 'text');
  const first = images();
  assert.ok(first.length >= 5, 'a sheet, three panels and one repaint');
  for (const paint of first) {
    assert.equal(paint.body.model, 'google/gemini-nano-banana-3');
    assert.equal(paint.body.resolution, '1K');
    assert.equal('quality' in paint.body, false);
    assert.equal('output_format' in paint.body, false);
  }
  assert.ok(first[1].body.input_references.length >= 1, 'the cast sheet goes along as a reference');
  const story = (await call('/api/story')).body;
  assert.match(story.chapters[0].panels[0].image.srcset, /-w480\.jpg 480w/); // the PNG was cropped and resized

  // The catalogue reaches the desk, with prices and what each painter takes.
  const models = (await call('/api/admin/models')).body;
  assert.deepEqual(models.catalogue.image.map(model => model.id), ['google/gemini-nano-banana-3', 'openai/gpt-image-2', 'recraft/recraft-v2']);
  assert.deepEqual(models.catalogue.text.map(model => model.id), ['google/gemini-4-neon', 'tiny/judge-mini']); // image and audio models are not offered as writers
  assert.deepEqual(models.catalogue.vision.map(model => model.id), ['google/gemini-4-neon']);
  assert.equal(models.catalogue.text[0].inUsd, 3);
  assert.equal(models.catalogue.music[0].id, 'google/lyria-3-clip-preview');

  // Choices are checked: unknown ids and models that cannot do the job are refused.
  const refused = async (choice, pattern) => { const answer = await call('/api/admin/models', { models: choice }); assert.equal(answer.status, 400); assert.match(answer.body.error, pattern); };
  await refused({ text: 'nobody/no-such-model' }, /no model called nobody\/no-such-model/);
  await refused({ vision: 'tiny/judge-mini' }, /does not read pictures/);
  await refused({ image: 'google/gemini-4-neon' }, /does not paint pictures/);
  await refused({ judge: 'not an id' }, /not a model id/);
  assert.equal((await call('/api/admin/state')).body.modelRoles.list.find(role => role.id === 'judge').chosen, '');

  // Swap the judge and the painter; the next chapter uses them, with no restart.
  const before = stub.calls.length;
  const saved = await call('/api/admin/models', { models: { judge: 'tiny/judge-mini', image: 'recraft/recraft-v2', imageQuality: 'low' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.modelRoles.list.find(role => role.id === 'judge').from, 'story');
  assert.equal(saved.body.models.image, 'recraft/recraft-v2');
  assert.equal((await call('/api/admin/generate', { option: 0 })).status, 200);
  state = await until(s => s.story.current === 2 && currentOf(s)?.state === 'open', 'chapter 2 poll');
  const later = stub.calls.slice(before);
  const judged = later.filter(c => /judge of realism/.test(c.body.messages?.[0]?.content || ''));
  assert.equal(judged.length, 1);
  assert.equal(judged[0].body.model, 'tiny/judge-mini');
  assert.deepEqual(judged[0].body.models, ['tiny/judge-mini', 'google/gemini-4-neon', 'anthropic/claude-fable-5.2']); // the narrator's model stands behind it; OpenRouter takes at most 3
  assert.equal(later.find(c => /You plan one chapter/.test(c.body.messages?.[0]?.content || '')).body.model, 'google/gemini-4-neon');
  const repainted = later.filter(c => c.path.endsWith('/images'));
  assert.equal(repainted.length, 3);
  for (const paint of repainted) {
    assert.equal(paint.body.model, 'recraft/recraft-v2');
    assert.equal('input_references' in paint.body, false); // this painter takes none
    assert.doesNotMatch(paint.body.prompt, /attached image/i); // and is not told about any
    assert.equal('resolution' in paint.body, false);
  }

  // The cost report: every call with its stage, panel, picture and what became of it.
  const report = (await call('/api/admin/costs')).body;
  assert.equal(report.entries.length, state.costs.calls);
  const paints = report.entries.filter(entry => entry.step === 'paint' || entry.step === 'repaint');
  assert.ok(paints.every(entry => entry.role === 'image' && entry.panel >= 1 && /^c000\d-p\d-[0-9a-f]{6}$/.test(entry.art) && entry.job));
  const one = paints.filter(entry => entry.chapter === 1 && entry.panel === 1);
  assert.deepEqual(one.map(entry => [entry.step, entry.round, entry.kept]), [['paint', 1, false], ['repaint', 2, true]]);
  assert.match(one[0].flaws.join(' '), /arm/);
  assert.match(one[0].lost, /fewer mistakes/);
  assert.match(one[0].thumb, /^\/media\/salt-lantern\/c0001-p1-[0-9a-f]{6}-w480\.jpg$/);
  assert.equal((await fetch(base + one[0].thumb)).status, 200); // the discarded picture's small copy is kept as evidence
  assert.match(one[1].why, /arm/);
  assert.equal(paints.filter(entry => entry.chapter === 2).every(entry => entry.kept && entry.model === 'recraft/recraft-v2' && entry.refs === 0), true);
  const writes = report.entries.filter(entry => entry.step === 'write' && entry.chapter === 1);
  assert.deepEqual(writes.map(entry => [entry.round, entry.kept]), [[1, false], [2, true]]); // the sceptical reader sent the first one back
  assert.match(writes[1].why, /sceptical reader/);
  assert.equal(report.entries.find(entry => entry.step === 'judge' && entry.chapter === 2).model, 'tiny/judge-mini');
  assert.equal(report.entries.find(entry => entry.step === 'look').role, 'vision');
  assert.equal(report.jobs[paints[0].job].kind, 'setup');
  assert.deepEqual(report.stages.map(stage => stage.id).slice(0, 3), ['genesis', 'cast', 'sheet']);

  // Views: one per reader per chapter per half hour; the desk's own reading does not count.
  const view = async (chapter, headers = {}) => (await (await fetch(`${base}/api/view`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ chapter }) })).json()).counted;
  assert.equal(await view(1, { cookie: `reader=${'a'.repeat(32)}` }), true);
  assert.equal(await view(1, { cookie: `reader=${'a'.repeat(32)}` }), false);
  assert.equal(await view(1, { cookie: `reader=${'b'.repeat(32)}` }), true);
  assert.equal(await view(2, { cookie: `reader=${'b'.repeat(32)}` }), true);
  assert.equal(await view(1, { cookie }), false);
  assert.equal(await view(99), false);
  assert.equal(await view('x'), false);
  const counted = (await call('/api/admin/costs')).body.chapters;
  assert.deepEqual(counted.map(chapter => [chapter.n, chapter.views, chapter.readers]), [[1, 2, 2], [2, 1, 1]]);

  // Model choices outlive a restart of the story; an empty field goes back to the default.
  assert.equal((await call('/api/admin/restart', { mode: 'seed' })).status, 200);
  state = await until(s => s.story && s.story.current <= 1, 'the new story');
  assert.equal(state.models.judge, 'tiny/judge-mini');
  assert.equal((await call('/api/admin/models', { models: { judge: '', image: '' } })).body.models.image, 'google/gemini-nano-banana-3');
  await until(s => !s.jobRunning && s.story && s.chapters.some(chapter => chapter.state === 'open'), 'the new story to settle');
  // The cost report keeps past stories: the archived one is still there, with its chapters, views and pictures.
  const all = (await call('/api/admin/costs')).body;
  assert.equal(all.stories.length, 2);
  const old = all.stories.find(item => !item.current), fresh = all.stories.find(item => item.current);
  assert.match(old.id, /^archive-\d{14}$/);
  assert.deepEqual(old.chapters.map(chapter => [chapter.n, chapter.views, chapter.readers]), [[1, 2, 2], [2, 1, 1]]);
  const keptOld = all.entries.find(entry => entry.storyKey === old.key && entry.step === 'paint' && entry.kept);
  assert.ok(keptOld.thumb.startsWith(`/media/${old.id}/`));
  assert.equal((await fetch(base + keptOld.thumb)).status, 200);
  assert.deepEqual(all.entries.filter(entry => entry.storyKey === old.key && entry.step === 'write' && entry.chapter === 1).map(entry => entry.kept), [false, true]);
  assert.ok(all.entries.some(entry => entry.storyKey === fresh.key));
  assert.equal(all.entries.filter(entry => entry.storyKey === 'other').length, 0);
  console.log('ok: models');
} finally {
  server.close();
  stub.close();
  rmSync(dataDir, { recursive: true, force: true });
  await database.stop();
}
