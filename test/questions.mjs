// The three-question poll: readers decide what happens next in three small questions, every
// winner happens, and the next chapter is written from all three.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStub } from './stub-openrouter.mjs';
import { startDatabase } from './pg.mjs';

const database = await startDatabase();

const stub = await startStub({ creature: true });
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-q-'));
const bcrypt = (await import('../server/vendor/bcryptjs.mjs')).default;
Object.assign(process.env, {
  DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60',
  AUTH_JSON: JSON.stringify({ users: [{ name: 'tester', hash: bcrypt.hashSync('questions-test-key', 4) }] }),
});
const { createServer } = await import('../server/server.mjs');
const { validateScript } = await import('../server/engine.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const call = async (path, body, cookie = '') => {
  const response = await fetch(base + path, body === undefined ? { headers: { cookie } } : { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null), cookie: (response.headers.get('set-cookie') || '').split(';')[0] };
};
async function until(check, label) {
  for (let i = 0; i < 300; i += 1) { const view = (await call('/api/story')).body; if (check(view)) return view; await fetch(`${base}/api/tick`, { method: 'POST' }); await sleep(25); }
  throw new Error(`timed out waiting for ${label}`);
}

try {
  let view = await until(v => v.ballot, 'chapter 1');
  assert.equal(view.ballot.options, undefined);
  assert.deepEqual(view.ballot.questions.map(question => [question.title, question.options.length, question.myVote]), [['The lantern', 3, null], ['The water', 3, null], ['Odo', 3, null]]);
  assert.equal(view.ballot.questions[0].options[0].label, 'Mara sets the lantern down.');

  // One reader answers two questions and changes one answer; a second reader answers one.
  const first = await call('/api/vote', { chapter: 1, question: 0, option: 1, label: 'Mara throws the lantern overboard.' });
  assert.equal(first.status, 200);
  assert.equal(first.body.ballot.questions[0].myVote, 1);
  assert.equal((await call('/api/vote', { chapter: 1, question: 2, option: 0 }, first.cookie)).status, 200);
  assert.equal((await call('/api/vote', { chapter: 1, question: 2, option: 2 }, first.cookie)).body.ballot.questions[2].myVote, 2);
  const second = await call('/api/vote', { chapter: 1, question: 0, option: 1 });
  assert.deepEqual(second.body.ballot.questions.map(question => question.options.map(option => option.votes)), [[0, 2, 0], [0, 0, 0], [0, 0, 1]]);
  assert.equal((await call('/api/vote', { chapter: 1, question: 0, option: 0, label: 'Not what the page showed' }, first.cookie)).status, 409);
  assert.equal((await call('/api/vote', { chapter: 1, question: 5, option: 0 }, first.cookie)).status, 400);
  assert.equal((await call('/api/vote', { chapter: 1, option: 0 }, first.cookie)).status, 400); // no question named
  assert.equal((await call('/api/vote', { chapter: 1, question: 1, option: 3 }, first.cookie)).status, 400);

  // The director closes the poll, overriding the unanswered question; the others go to the readers.
  const admin = await call('/api/admin/login', { name: 'tester', key: 'questions-test-key' });
  assert.equal((await call('/api/admin/option', { question: 0, index: 1, label: 'Changed after the fact.' }, admin.cookie)).status, 409); // has votes
  assert.equal((await call('/api/admin/option', { question: 1, index: 0, label: 'The shape below sinks out of sight.' }, admin.cookie)).status, 200);
  const state = (await call('/api/admin/state', undefined, admin.cookie)).body;
  assert.deepEqual(state.chapters[0].askCounts, [[0, 2, 0], [0, 0, 0], [0, 0, 1]]);
  assert.equal(state.story.pollStyle, 'questions');
  assert.equal((await call('/api/admin/generate', { picks: [null, 2, null] }, admin.cookie)).status, 200);
  view = await until(v => v.chapters.length === 2 && v.ballot, 'chapter 2');
  // The page layout rotates: chapter 1 is a strip over two portraits, chapter 2 a portrait beside two strips.
  assert.deepEqual([view.chapters[0].layout, view.chapters[0].panels.map(panel => panel.shape)], ['wide-top', ['wide', 'tall', 'tall']]);
  assert.deepEqual([view.chapters[1].layout, view.chapters[1].panels.map(panel => panel.shape)], ['tall-left', ['tall', 'wide', 'wide']]);
  const paints = stub.calls.filter(item => item.path.endsWith('/images') && /One panel of a comic/.test(item.body.prompt)).slice(-3).map(item => item.body);
  assert.deepEqual(paints.map(body => body.aspect_ratio).sort(), ['16:9', '16:9', '4:5']);
  assert.match(paints.find(body => body.aspect_ratio === '4:5').prompt, /portrait-format|comic, portrait\./);
  const chosen = view.chapters[1].chosen;
  assert.deepEqual(chosen.picks, [{ about: 'The lantern', label: 'Mara throws the lantern overboard.' }, { about: 'The water', label: 'A cutter comes round the bell tower.' }, { about: 'Odo', label: 'Odo laughs at the whole thing.' }]);
  assert.equal(chosen.by, 'director');
  assert.deepEqual(view.chapters[0].poll.questions.map(question => question.winner), [1, 2, 2]);
  assert.deepEqual(view.chapters[0].poll.questions[0].options.map(option => option.votes), [0, 2, 0]);
  const narrator = stub.calls.filter(item => item.path.endsWith('/chat/completions') && /narrator of a community-voted/.test(item.body.messages[0].content)).at(-1).body;
  assert.match(narrator.messages[0].content, /THE VOTE\. Readers do not choose a plan/);
  // The state of the world is carried from chapter to chapter, and readers see the hour and the weather.
  assert.match(narrator.messages.at(-1).content, /THE STATE OF THE WORLD NOW[^]*- When: dusk, day 1\n- Weather and temperature: cold drizzle, about 5 degrees[^]*- Odo: burned hand, frightened/);
  assert.match(stub.calls.find(item => /narrator of a community-voted/.test(item.body.messages?.[0]?.content || '')).body.messages.at(-1).content, /THE STATE OF THE WORLD is not written down yet/);
  assert.deepEqual(view.chapters[0].conditions, { when: 'dusk, day 1', weather: 'cold drizzle, about 5 degrees' });
  assert.equal(state.story.state.people.length, 2);
  // The judge chose the second of three courses, and the narrator was told to follow it.
  assert.match(narrator.messages.at(-1).content, /THE COURSE OF THIS CHAPTER[^]*sit very still until the shape passes[^]*- Odo keeps his burned hand out of the water\./);
  const judged = stub.calls.find(item => /judge of realism for a story/.test(item.body.messages?.[0]?.content || '')).body;
  assert.match(judged.messages.at(-1).content, /THE POSSIBLE COURSES:\n1\. Mara drops the lantern[^]*3\. The lantern explodes/);
  assert.equal(judged.temperature, 0.1);
  assert.equal(state.chapters[0].plan.pick, 2);
  assert.match(narrator.messages.at(-1).content, /PAGE LAYOUT FOR THIS CHAPTER: panel 1 is portrait \(4:5\), panel 2 is landscape \(16:9\), panel 3 is landscape/);
  assert.match(narrator.messages.at(-1).content, /THE READERS DECIDED WHAT HAPPENS NEXT[^]*1\. \(The lantern\) Mara throws the lantern overboard\.[^]*3\. \(Odo\) Odo laughs at the whole thing\.[^]*FORTUNE: d20 = \d+/);
  assert.equal((await call('/api/vote', { chapter: 1, question: 0, option: 0 }, first.cookie)).status, 409); // that poll is closed

  // The narrator's reply is held to the format: three questions of three one-sentence alternatives.
  const sample = { title: 't', recap: 'r', panels: ['wide', 'medium', 'close'].map(size => ({ picture: 'Mara and Odo at the gate, waiting.', shot: { size }, caption: 'Mara and Odo reach the gate.', lines: [] })) };
  const ask = (about, options) => ({ about, options });
  const good = [ask('Mara', ['Mara knocks.', 'Mara waits.', 'Mara turns back.']), ask('The gate', ['The gate opens.', 'The gate stays shut.', 'A guard looks out.']), ask('Odo', ['Odo hums.', 'Odo sulks.', 'Odo keeps watch.'])];
  assert.equal(validateScript({ ...sample, questions: good }, { strict: true, asking: true, known: 'Mara Odo' }).questions.length, 3);
  assert.throws(() => validateScript({ ...sample, questions: good.slice(0, 2) }, { strict: true, asking: true }), /exactly 3 questions/);
  assert.throws(() => validateScript({ ...sample, options: [{ label: 'a' }, { label: 'b' }] }, { strict: true, asking: true }), /exactly 3 questions/);
  assert.throws(() => validateScript({ ...sample, questions: [good[0], good[1], ask('Odo', ['Odo hums.', 'Odo sulks.'])] }, { strict: true, asking: true }), /exactly 3 alternatives/);
  assert.throws(() => validateScript({ ...sample, questions: [good[0], good[1], ask('Odo', ['Odo hums. Then he stops.', 'Odo sulks.', 'Odo keeps watch.'])] }, { strict: true, asking: true }), /one short sentence/);
  assert.throws(() => validateScript({ ...sample, questions: [good[0], good[1], ask('Odo', ['Odo prays to the Hollow Saints.', 'Odo sulks.', 'Odo keeps watch.'])] }, { strict: true, asking: true, known: 'Mara Odo' }), /relies on "Hollow", "Saints"/);
  // A creature that comes back gets one model sheet, painted beside a person for scale, and
  // every picture that names it is painted from that sheet with its size spelled out.
  {
    const images = stub.calls.filter(item => item.path.endsWith('/images')).map(item => item.body);
    const models = images.filter(body => /Model sheet of one figure/.test(body.prompt));
    assert.equal(models.length, 1, 'one model sheet for the eel, however many chapters name it');
    assert.match(models[0].prompt, /the pale eel: A chalk-white eel[^]*grey silhouette of a grown person 1\.8 metres/);
    const withEel = images.filter(body => /One panel of a comic/.test(body.prompt) && /pale eel circles/.test(body.prompt));
    assert.ok(withEel.length >= 1);
    for (const body of withEel) { assert.match(body.prompt, /Attached image number \d is the model sheet of the pale eel/); assert.match(body.prompt, /Scale: every creature/); assert.ok(body.input_references.length >= 2); }
  }
  console.log('ok: questions');
} finally {
  server.close();
  stub.close();
  rmSync(dataDir, { recursive: true, force: true });
  await database.stop();
}
