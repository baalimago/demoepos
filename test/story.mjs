// Runs the whole loop against a stub OpenRouter: setup, chapter 1, votes, poll close with a
// seeded roll, chapter 2, the "nobody voted" extension, and the art-is-late fallback.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { startStub } from './stub-openrouter.mjs';

let failImages = false;
const stub = await startStub({ fail: call => failImages && call.path.endsWith('/images') });
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-story-'));
Object.assign(process.env, {
  DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '0.01', // 0.6 s polls
});
const { createServer } = await import('../server/server.mjs');
const { validateScript, outcomeOf, computeLayout, cleanSubjects } = await import('../server/engine.mjs');

const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const tick = async () => (await fetch(`${base}/api/tick`, { method: 'POST' })).json();
const story = async cookie => (await fetch(`${base}/api/story`, { headers: cookie ? { cookie } : {} })).json();
async function until(check, label) {
  for (let i = 0; i < 200; i += 1) { const view = await story(); if (check(view)) return view; await sleep(25); }
  throw new Error(`timed out waiting for ${label}`);
}
async function vote(chapter, option, cookie) {
  const response = await fetch(`${base}/api/vote`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify({ chapter, option }),
  });
  const set = response.headers.get('set-cookie');
  return { status: response.status, body: await response.json(), cookie: cookie || (set ? set.split(';')[0] : null) };
}

try {
  // Validators
  assert.throws(() => validateScript({ title: 'x' }), /script rejected/);
  assert.match(outcomeOf(1), /disaster/);
  assert.match(outcomeOf(20), /triumph/);

  // The first tick starts the story: it answers at once with a job id, and in the background
  // setup paints the model sheet, then chapter 1 is written and painted.
  const first = await tick();
  assert.equal(first.dispatched.length, 1);
  let view;
  view = await until(v => v.ballot, 'chapter 1');
  assert.equal(view.chapters.length, 1);
  assert.equal(view.chapters[0].title, 'Stub chapter 1');
  assert.equal(view.chapters[0].chosen, null);
  assert.equal(view.ballot.options.length, 3);
  assert.equal(stub.calls[0].auth, 'Bearer test-key');
  assert.equal(stub.calls.filter(call => call.path.endsWith('/images')).length, 4); // sheet + one picture per panel
  assert.ok(stub.calls.some(call => Array.isArray(call.body.messages?.[1]?.content) && call.body.messages[1].content[1].image_url.url.startsWith('data:image/jpeg;base64,')));
  const [, firstPanel, secondPanel] = stub.calls.filter(call => call.path.endsWith('/images')).map(call => call.body);
  assert.equal(firstPanel.input_references.length, 1); // panel 1: the model sheet rides along
  assert.equal(firstPanel.aspect_ratio, '16:9');
  assert.equal(secondPanel.input_references.length, 2); // panels 2 and 3: the sheet and panel 1
  assert.equal(secondPanel.aspect_ratio, '4:5');
  assert.equal(new Set(view.chapters[0].panels.map(panel => panel.image.src)).size, 3); // three different pictures
  // Each picture is cropped to its panel's shape and served in several widths, never larger than painted.
  const [wideArt, tallArt] = view.chapters[0].panels.map(panel => panel.image);
  assert.equal(firstPanel.output_format, 'jpeg');
  assert.equal(firstPanel.output_compression, 90);
  assert.deepEqual([wideArt.w, wideArt.h], [1344, 756]); // 16:9 crop of the 1344x768 original
  assert.deepEqual(wideArt.srcset.split(', ').map(part => part.split(' ')[1]), ['480w', '800w', '1200w', '1344w']);
  assert.deepEqual([tallArt.w, tallArt.h], [614, 768]); // 4:5 centre crop
  assert.match(tallArt.srcset, /-w480\.jpg 480w, .*-w614\.jpg 614w$/);
  const small = await fetch(base + wideArt.srcset.split(' ')[0]);
  assert.equal(small.headers.get('content-type'), 'image/jpeg');
  assert.ok((await small.arrayBuffer()).byteLength < 40_000);
  assert.ok(!JSON.stringify(view).includes('Wide shot')); // the painter's brief is not for readers
  // Lettering placement: the stub says Mara's face is top-left in every picture, so no caption sits there.
  const [wide, , third] = view.chapters[0].panels;
  assert.ok(['tr', 'bl', 'br'].includes(wide.place), `caption at ${wide.place}`);
  assert.ok(['tr', 'bl', 'br'].includes(third.place), `caption at ${third.place}`);
  assert.equal(view.chapters[0].panels[1].place, null); // no caption in panel 2
  const script = { panels: [{ caption: 'A caption.', lines: [] }, { caption: '', lines: [{ speaker: 'Odo', text: 'Hm.' }] }] };
  const face = box => [{ subjects: [{ name: 'Odo', kind: 'face', box }] }];
  assert.equal(computeLayout(script, null)[0].caption, 'below'); // never analysed: cover nothing
  assert.equal(computeLayout(script, face([0, 0, 1, 1]))[0].caption, 'below'); // a face everywhere
  assert.equal(computeLayout(script, face([0.8, 0.1, 0.95, 0.4]))[0].caption, 'tl');
  assert.equal(computeLayout(script, face([0.1, 0.05, 0.3, 0.3]))[0].caption, 'tr');
  assert.equal(computeLayout(script, face([0.8, 0.1, 0.95, 0.4]))[1].caption, null);
  assert.equal(cleanSubjects([{ name: 'x', kind: 'face', box: [100, 200, 300, 400] }, { box: [0, 0, 0, 0] }, null])[0].box[2], 0.3);
  const image = await fetch(base + view.chapters[0].panels[0].image.src);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  assert.equal((await fetch(`${base}/media/salt-lantern/..%2Fstory.json`)).status, 404);
  assert.ok(!JSON.stringify(view).includes('seed'));

  // Nobody voted: the poll extends instead of generating.
  await sleep(700);
  assert.deepEqual((await tick()).dispatched, []);
  view = await story();
  assert.equal(view.ballot.extended, 1);
  const callsBefore = stub.calls.length;

  // Three readers vote; one changes their mind. Option 1 wins 2 to 1.
  const a = await vote(1, 0);
  assert.equal(a.status, 200);
  assert.ok(a.cookie.startsWith('reader='));
  assert.equal(a.body.ballot.myVote, 0);
  const b = await vote(1, 1);
  const c = await vote(1, 2);
  await vote(1, 1, c.cookie);
  view = await story(a.cookie);
  assert.deepEqual(view.ballot.options.map(option => option.votes), [1, 2, 0]);
  assert.equal(view.ballot.myVote, 0);
  assert.equal((await vote(1, 9, a.cookie)).status, 400);
  // Junk must not count as a vote for option A, and a vote for wording the reader did not see is refused.
  for (const junk of [null, '', [], '0']) assert.equal((await vote(1, junk, a.cookie)).status, 400);
  const post = body => fetch(`${base}/api/vote`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: a.cookie }, body });
  assert.equal((await post('null')).status, 400);
  assert.equal((await post(JSON.stringify({ chapter: 1, option: 0, label: 'Not what the page showed' }))).status, 409);
  assert.equal((await post(JSON.stringify({ chapter: 1, option: 0, label: view.ballot.options[0].label }))).status, 200);
  // A malformed request target answers 400 and the server stays up.
  const raw = await new Promise(resolve => {
    const socket = net.connect(server.address().port, '127.0.0.1', () => socket.write('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    let data = ''; socket.on('data', chunk => { data += chunk; }); socket.on('close', () => resolve(data));
  });
  assert.match(raw, /^HTTP\/1\.1 400/);
  assert.deepEqual((await story(a.cookie)).ballot.options.map(option => option.votes), [1, 2, 0]);
  assert.equal((await vote(7, 0, a.cookie)).status, 409);

  // Poll closes on the next tick: tally, roll, chapter 2.
  await sleep(700);
  assert.equal((await tick()).dispatched.length, 1);
  view = await until(v => v.chapters.length === 2 && v.ballot, 'chapter 2');
  const chosen = view.chapters[1].chosen;
  assert.equal(chosen.label, 'Douse the lantern in the bilge');
  assert.equal(chosen.votes, 2);
  assert.equal(chosen.total, 3);
  assert.ok(chosen.d20 >= 1 && chosen.d20 <= 20);
  assert.equal((await vote(1, 0, b.cookie)).status, 409); // the old poll is closed
  const narrator = stub.calls.slice(callsBefore).find(call => call.path.endsWith('/chat/completions')).body.messages[1].content;
  assert.match(narrator, /THE READERS VOTED: "Douse the lantern in the bilge"/);
  assert.match(narrator, new RegExp(`d20 = ${chosen.d20}`));
  assert.match(narrator, /Fact from chapter 1/);

  // Painter down: the chapter still publishes, over the previous art, marked late.
  failImages = true;
  await vote(2, 0, a.cookie);
  await sleep(700);
  await tick();
  view = await until(v => v.chapters.length === 3, 'chapter 3');
  assert.equal(view.chapters[2].artLate, true);
  assert.deepEqual(view.chapters[2].panels.map(panel => panel.image.src), view.chapters[1].panels.map(panel => panel.image.src));
  failImages = false;

  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.engine.chapter, 3);
  assert.ok(status.engine.spendUsd > 0);
  // Failed calls are in the ledger too, with no cost.
  const { costSummary } = await import('../server/engine.mjs');
  const costs = costSummary(100);
  assert.equal(costs.failedCalls, 6); // three panels, two tries each
  assert.ok(costs.recent.some(entry => !entry.ok && entry.step === 'paint' && entry.costUsd === null && /forced failure/.test(entry.error)));
  console.log('ok: story');
} finally {
  server.close();
  stub.close();
  rmSync(dataDir, { recursive: true, force: true });
}
