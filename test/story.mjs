// Runs the whole loop against a stub OpenRouter: setup, chapter 1, votes, poll close with a
// seeded roll, chapter 2, the "nobody voted" extension, and the art-is-late fallback.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { startStub } from './stub-openrouter.mjs';

let failImages = false;
const stub = await startStub({ fail: call => failImages && call.path.endsWith('/images'), anatomy: n => n === 1 });
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-story-'));
Object.assign(process.env, {
  DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '0.01', POLL_STYLE: 'decision', FOUNDING_OPTIONS: 'fixed', HERO_PICKS: 'off', // 0.6 s polls
  IMAGE_MODEL: 'openai/gpt-image-2', // this file covers the JPEG path; test/models.mjs covers other painters
});
const { createServer } = await import('../server/server.mjs');
const { validateScript, outcomeOf, cleanSubjects, cleanAnatomy, costSummary } = await import('../server/engine.mjs');
const { placeLetters, tailOf, toFrame, after } = await import('../public/layout.js');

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
  assert.equal(stub.calls.filter(call => call.path.endsWith('/images')).length, 5); // sheet + one picture per panel + one repaint (see anatomy below)
  assert.ok(stub.calls.some(call => Array.isArray(call.body.messages?.[1]?.content) && call.body.messages[1].content[1].image_url.url.startsWith('data:image/jpeg;base64,')));
  const [, firstPanel, , secondPanel] = stub.calls.filter(call => call.path.endsWith('/images')).map(call => call.body);
  assert.equal(firstPanel.input_references.length, 2); // panel 1: the model sheet and the floor plan ride along
  assert.equal(firstPanel.aspect_ratio, '16:9');
  assert.equal(secondPanel.input_references.length, 2); // panels with a plan: the sheet and the plan, no earlier panel
  assert.equal(secondPanel.aspect_ratio, '4:5');
  assert.deepEqual(view.chapters[0].consequences, ["Odo's oar hand is burned in chapter 1; he rows badly."]);
  assert.throws(() => validateScript({ title: 't', recap: 'r', tempo: 'peak', panels: [] }, { strict: true, tempo: 'quiet' }), /must be "tempo": "quiet"/);
  assert.match(secondPanel.prompt, /Medium shot/); // the narrator's shot plan reaches the painter
  assert.match(firstPanel.prompt, /MOOD: quiet, uneasy[^]*FRAMING: Wide shot, from the camera on the plan/);
  assert.doesNotMatch(firstPanel.prompt, /Camera high/); // the plan's camera sets the angle
  assert.equal(stub.calls.filter(call => call.path.endsWith('/images')).at(-1).body.input_references.length, 1); // a detail shot is painted from the cast sheet alone
  assert.equal(view.ballot.dilemma, 'Something huge is rising under the skiff. What do Mara and Odo do with the lantern?');
  // The narrator's reply must set the vote up: a question, and options that use only what the chapter showed.
  const sample = { title: 't', recap: 'r', dilemma: 'The guard wants a name. Who does Mara say she is?', panels: ['wide', 'medium', 'close'].map(size => ({ picture: 'Mara and Odo at the gate, waiting.', shot: { size }, caption: 'Mara and Odo reach the gate.', lines: [] })) };
  const options = [{ label: 'Give her real name', detail: 'Honest and quick, but the guard may know it.' }, { label: 'Claim to be a pilgrim', detail: 'It may pass, but pilgrims get searched.' }, { label: 'Call on the Hollow Saints', detail: 'A gale would scatter the guard, but binds them to a favour.' }];
  assert.throws(() => validateScript({ ...sample, options }, { strict: true }), /relies on "Hollow", "Saints"/);
  assert.throws(() => validateScript({ ...sample, dilemma: '', options: options.slice(0, 2) }, { strict: true }), /dilemma/);
  assert.throws(() => validateScript({ ...sample, options: options.slice(0, 2), panels: sample.panels.map(panel => ({ ...panel, shot: { size: 'wide' } })) }, { strict: true }), /different shot sizes/);
  assert.equal(validateScript({ ...sample, options }).options.length, 3); // a director's edit is not held to that
  assert.equal(validateScript({ ...sample, options: options.slice(0, 2) }, { strict: true, known: 'Mara Odo' }).panels[2].shot.size, 'close');
  assert.equal(new Set(view.chapters[0].panels.map(panel => panel.image.src)).size, 3); // three different pictures
  // Each picture is cropped to its panel's shape and served in several widths, never larger than painted.
  const [wideArt, tallArt] = view.chapters[0].panels.map(panel => panel.image);
  assert.equal(firstPanel.output_format, 'jpeg');
  assert.equal(firstPanel.output_compression, 90);
  assert.deepEqual([wideArt.w, wideArt.h], [1344, 756]); // 16:9 crop of the 1344x768 original
  assert.deepEqual(wideArt.srcset.split(', ').map(part => part.split(' ')[1]), ['480w', '800w', '1200w', '1344w']);
  assert.deepEqual([tallArt.w, tallArt.h], [614, 768]); // 4:5 centre crop
  assert.match(tallArt.srcset, /-w480\.jpg 480w, .*-w614\.jpg 614w$/);
  // Link previews: the home page describes the story, /chapter/1 that chapter, each with a 1200 x 630 picture.
  const home = await (await fetch(`${base}/`)).text();
  assert.match(home, /<title>The Salt Lantern · Demoepos<\/title>/);
  assert.ok(home.includes(`<meta property="og:url" content="${base}/">`));
  assert.match(home, /Chapter 1 is out: vote on what happens next\./);
  assert.match(home, /<meta name="twitter:card" content="summary_large_image">/);
  assert.ok(!home.includes('share:start'));
  const one = await (await fetch(`${base}/chapter/1`)).text();
  assert.match(one, /<meta property="og:title" content="The Salt Lantern, chapter 1: Stub chapter 1">/);
  assert.match(one, /<meta property="og:description" content="Chapter 1 opens over the drowned rooftops of Verrow, and the lantern burns cold blue\.">/);
  assert.ok(one.includes(`<link rel="canonical" href="${base}/chapter/1">`));
  assert.match(one, /<meta property="og:image:width" content="1200">/);
  const shareUrl = /<meta property="og:image" content="http:\/\/[0-9.:]+(\/media\/salt-lantern\/og-[a-z0-9-]+\.jpg)">/.exec(one)[1];
  assert.ok(home.includes(shareUrl)); // the story's preview shows its newest chapter
  const shareImage = await fetch(base + shareUrl);
  assert.equal(shareImage.headers.get('content-type'), 'image/jpeg');
  const decoded = (await import('../server/vendor/jpeg-decoder.cjs')).default(Buffer.from(await shareImage.arrayBuffer()));
  assert.deepEqual([decoded.width, decoded.height], [1200, 630]);
  assert.match(await (await fetch(`${base}/chapter/99`)).text(), /<title>The Salt Lantern · Demoepos<\/title>/); // not out yet: the story's tags
  assert.equal((await fetch(`${base}/chapter/x`)).status, 404);
  const small = await fetch(base + wideArt.srcset.split(' ')[0]);
  assert.equal(small.headers.get('content-type'), 'image/jpeg');
  assert.ok((await small.arrayBuffer()).byteLength < 40_000);
  assert.ok(!JSON.stringify(view).includes('Wide shot')); // the painter's brief is not for readers
  // The page gets what it must not cover, and places the lettering itself (public/layout.js).
  const keep = view.chapters[0].panels[0].keep;
  assert.deepEqual(keep.map(subject => subject.kind), ['face', 'figure', 'face']);
  assert.equal(keep[2].box[0], 0.65); // a 0..1000 grid is brought to fractions
  assert.equal(cleanSubjects([{ name: 'x', kind: 'face', box: [100, 200, 300, 400] }, { box: [0, 0, 0, 0] }, null])[0].box[2], 0.3);
  // Anatomy: the stub's first look saw a three-armed Mara, so panel 1 was painted twice and
  // the second, clean picture was kept. The other panels were painted once.
  const paints = stub.calls.filter(call => call.path.endsWith('/images') && /One panel of a comic/.test(call.body.prompt));
  assert.equal(paints.length, 4);
  assert.match(paints[1].body.prompt, /thrown away for: .*Mara Venn is drawn with 3 arms/);
  assert.doesNotMatch(paints[0].body.prompt, /thrown away/);
  assert.match(paints[0].body.prompt, /STYLE: [^]*CHARACTERS:[^]*WHAT HAPPENS: [^]*FLOOR PLAN: attached image number 2[^]*The floor plan wins[^]*Leave a calm, plain area at the top/);
  assert.doesNotMatch(paints[0].body.prompt, /not a poster|STAGING\.|Ways through/); // the lean brief: no rules on restraint, no positions in words
  const ledger = costSummary(20).recent.map(entry => entry.step);
  assert.equal(ledger.filter(step => step === 'repaint').length, 1);
  assert.equal(ledger.filter(step => step === 'look').length, 4);
  assert.deepEqual(cleanAnatomy({ people: [{ name: 'Odo', arms: 2, hands: 3 }], problems: ['Mara has a sixth finger'] }), ['Mara has a sixth finger', 'Odo is drawn with 3 hands']);
  assert.deepEqual(cleanAnatomy({ people: [{ name: 'Odo', arms: 3 }], problems: ['Odo has an extra arm on the ledge'] }), ['Odo has an extra arm on the ledge']);
  assert.deepEqual(cleanAnatomy({ people: [{ name: 'Odo', arms: 2, hands: 1, legs: 0 }] }), []);

  // Lettering inside a 470 x 588 panel: caption first, then the lines, in reading order, off the faces.
  {
    const W = 470, H = 588;
    const mara = { kind: 'face', x: 90, y: 300, w: 90, h: 100 }, odo = { kind: 'face', x: 300, y: 250, w: 90, h: 110 };
    const items = [{ kind: 'caption', w: 330, h: 70, face: null }, { kind: 'bubble', w: 230, h: 70, face: mara }, { kind: 'bubble', w: 220, h: 80, face: odo }];
    const spots = placeLetters({ W, H, items, keep: [mara, odo] });
    assert.ok(spots, 'the lettering fits');
    const rects = spots.map((spot, i) => ({ ...spot, w: items[i].w, h: items[i].h }));
    assert.ok(rects[0].y < 20, 'the caption sits in a top corner');
    for (let i = 1; i < rects.length; i += 1) assert.ok(after(rects[i - 1], rects[i]), `item ${i + 1} reads after item ${i}`);
    const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    for (const rect of rects) { assert.ok(!hit(rect, mara) && !hit(rect, odo), 'no face is covered'); assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.w <= W && rect.y + rect.h <= H); }
    for (let i = 0; i < rects.length; i += 1) for (let j = 0; j < i; j += 1) assert.ok(!hit(rects[i], rects[j]), 'pieces do not overlap');
    const tail = tailOf({ x: 10, y: 100, w: 220, h: 70 }, mara);
    assert.equal(tailOf({ x: 60, y: 228, w: 220, h: 70 }, mara), null); // right above the face: no tail needed
    assert.equal(tail.length, 3);
    assert.ok(!hit({ x: tail[2][0], y: tail[2][1], w: 0.1, h: 0.1 }, mara), 'the tail stops short of the face');
    // A face filling the panel, or more words than the panel can hold: nothing goes in.
    assert.equal(placeLetters({ W, H, items, keep: [{ kind: 'face', x: 0, y: 0, w: W, h: H }] }), null);
    assert.equal(placeLetters({ W: 200, H: 120, items, keep: [] }), null);
    assert.deepEqual(toFrame([0.25, 0, 0.75, 1], 400, 500, 800, 500), { x: 0, y: 0, w: 400, h: 500 }); // a 16:10 picture cropped to 4:5
  }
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
  assert.match(narrator, /WHAT THE HEROES DO: "Douse the lantern in the bilge"/);
  assert.match(narrator, /LASTING CONSEQUENCES OF EARLIER CHOICES[^]*\(chapter 1\) Odo's oar hand is burned/); // what a choice cost is carried forward
  assert.match(narrator, /TEMPO IS YOURS|THIS IS A QUIET CHAPTER|THIS CHAPTER BUILDS/);
  assert.ok(narrator.includes(`FORTUNE: ${chosen.outcome}`));
  assert.doesNotMatch(narrator, /d20|readers? (voted|decided)|community-voted/); // the narrator is not told how the events were chosen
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
  const costs = costSummary(100);
  assert.equal(costs.failedCalls, 6); // three panels, two tries each
  assert.ok(costs.recent.some(entry => !entry.ok && entry.step === 'paint' && entry.costUsd === null && /forced failure/.test(entry.error)));
  console.log('ok: story');
} finally {
  server.close();
  stub.close();
  rmSync(dataDir, { recursive: true, force: true });
}
