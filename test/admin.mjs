// The director's desk against a stub OpenRouter: sign-in from bcrypt hashes, session checks,
// manual generation with the director's own storyline, the review gate, ballot edit rules.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from '../server/vendor/bcryptjs.mjs';
import { startStub } from './stub-openrouter.mjs';
import { startDatabase } from './pg.mjs';

const database = await startDatabase();

const stub = await startStub();
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-admin-'));
const KEY = 'correct-horse-battery';
Object.assign(process.env, {
  VOTE_REQUESTS_PER_MINUTE: '80',
  DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60', POLL_STYLE: 'decision', FOUNDING_OPTIONS: 'fixed', HERO_PICKS: 'off',
  AUTH_JSON: JSON.stringify({ users: [{ name: 'tester', hash: bcrypt.hashSync(KEY, 4), role: 'owner' }, { name: 'broken', hash: 'not-a-hash' }] }),
});
const { createServer } = await import('../server/server.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let cookie = '';
async function call(path, body, headers = {}) {
  const response = await fetch(base + path, body === undefined ? { headers: { cookie, ...headers } }
    : { method: 'POST', headers: { 'content-type': 'application/json', cookie, ...headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null), setCookie: response.headers.get('set-cookie') };
}
const story = async () => (await call('/api/story')).body;
async function until(check, label) {
  for (let i = 0; i < 200; i += 1) { const state = (await call('/api/admin/state')).body; if (check(state)) return state; await sleep(25); }
  throw new Error(`timed out waiting for ${label}`);
}
const currentOf = state => state.chapters.find(chapter => chapter.n === state.story.current);

try {
  // No session, no entry: every admin route but login refuses.
  assert.equal((await call('/api/admin/state')).status, 401);
  assert.equal((await call('/api/admin/generate', {})).status, 401);
  assert.equal((await call('/api/admin/restart', {})).status, 401);
  assert.equal((await call('/api/admin/login', { name: 'tester', key: 'wrong-key-123' })).status, 401);
  assert.equal((await call('/api/admin/login', { name: 'tester', key: '' })).status, 401);
  assert.equal((await call('/api/admin/login', { key: KEY })).status, 401); // a password without a name signs nobody in
  assert.equal((await call('/api/admin/login', { name: 'broken', key: 'not-a-hash' })).status, 401); // a malformed entry in auth.json is no user
  cookie = `admin=${'0'.repeat(64)}`;
  assert.equal((await call('/api/admin/state')).status, 401); // a made-up session token
  cookie = '';

  assert.equal((await call('/api/admin/login', { name: 'nobody', key: KEY })).status, 401); // the right password under another name
  assert.equal((await call('/api/admin/login', { name: 'Tester', key: 'wrong-key-123' })).status, 401);
  assert.equal((await call('/api/admin/login', { name: ' Tester ', key: KEY })).body.name, 'tester'); // the username is not case-sensitive
  const login = await call('/api/admin/login', { name: 'tester', key: KEY });
  assert.equal(login.status, 200);
  assert.equal(login.body.name, 'tester');
  assert.match(login.setCookie, /^__Host-session=[0-9a-f]{64}; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Lax; Secure/); // 30 days
  cookie = login.setCookie.split(';')[0];
  assert.equal((await call('/api/admin/dials', { review: true }, { origin: 'https://evil.example' })).status, 403); // cross-site write
  assert.equal((await fetch(`${base}/api/admin/pause`, { method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body: '{}' })).status, 415);
  assert.equal((await fetch(`${base}/admin`)).status, 200);

  // Start the story and wait for chapter 1's poll.
  await fetch(`${base}/api/tick`, { method: 'POST' });
  let state = await until(s => s.story && currentOf(s)?.state === 'open', 'chapter 1 poll');
  assert.equal(state.admin, 'tester');

  // Cost telemetry: every OpenRouter call is in the ledger with the cost it reported.
  // The stub charges 0.04 per image, 0.01 per chat call and 0.002 per vision call.
  assert.equal(state.costs.totalUsd, 0.2); // sheet, plan, judge, the floor plan, write, a failed check and a rewrite, the logic and shot checks, 3 pictures, 3 looks
  assert.equal(state.costs.monthUsd, 0.2);
  assert.equal(state.costs.budgetUsd, 35);
  assert.equal(state.costs.calls, 15);
  assert.equal(state.costs.unreportedCalls, 0);
  assert.deepEqual(state.costs.byChapter['1'], { usd: 0.16, calls: 14, text: 0.034, art: 0.12, vision: 0.006, other: 0 });
  assert.equal(state.costs.byChapter.setup.art, 0.04);
  // Each picture is checked right after it is painted; panels 2 and 3 run side by side.
  for (const [step, count] of [['write', 2], ['check', 1], ['look', 3]]) assert.equal(state.costs.recent.filter(entry => entry.step === step).length, count); // the first decision failed the sceptical reader and was rewritten
  assert.deepEqual(state.costs.recent.slice(-3).map(entry => entry.step), ['judge', 'plan', 'sheet']);
  assert.equal(state.costs.recent.find(entry => entry.step === 'write').promptTokens, 1200);
  assert.equal(state.costs.recent.find(entry => entry.step === 'write').generationId, 'gen-stub');
  assert.equal(currentOf(state).images.length, 3);
  assert.equal((await (await fetch(`${base}/api/status`)).json()).engine.spendUsd, 0.2);

  // Ballot edits: an option with votes is locked, one without can change, a fourth can be added.
  const voter = await fetch(`${base}/api/vote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chapter: 1, option: 0 }) });
  assert.equal(voter.status, 200);
  assert.equal((await call('/api/admin/option', { index: 0, label: 'Changed after the fact' })).status, 409);
  assert.equal((await call('/api/admin/option', { index: 1, label: 'Sing to the lantern', detail: 'It might sing back.' })).status, 200);
  assert.equal((await call('/api/admin/option', { index: 3, label: 'A fourth way' })).status, 200);
  assert.equal((await call('/api/admin/option', { index: 4, label: 'A fifth way' })).status, 409);
  state = (await call('/api/admin/state')).body;
  assert.deepEqual(currentOf(state).counts, [1, 0, 0, 0]);
  assert.equal((await story()).ballot.options[1].label, 'Sing to the lantern');

  // Direction and the review gate.
  assert.equal((await call('/api/admin/dials', { review: true, direction: 'Build toward a drowned fleet.', nextNote: 'A storm hits.', pollMinutes: 45 })).status, 200);
  assert.equal((await call('/api/admin/dials', { pollMinutes: 0 })).status, 400);

  // Manual generation with the director's own storyline.
  assert.equal((await call('/api/admin/generate', { custom: { label: '' } })).status, 400);
  const callsBefore = stub.calls.length;
  const generated = await call('/api/admin/generate', { custom: { label: 'Sink the skiff on purpose', detail: 'No boat, no evidence.' }, note: 'Keep it wet.' });
  assert.equal(generated.status, 200);
  assert.ok(generated.body.job);
  assert.equal((await call('/api/admin/generate', {})).status, 409); // a job is running, or no open poll
  state = await until(s => currentOf(s)?.state === 'review', 'the draft');
  const draft = currentOf(state);
  assert.equal(draft.n, 2);
  assert.equal(draft.chosen.by, 'director');
  assert.equal(draft.chosen.label, 'Sink the skiff on purpose');
  const prompt = stub.calls.slice(callsBefore).find(c => c.path.endsWith('/chat/completions')).body.messages[1].content;
  assert.match(prompt, /Build toward a drowned fleet/);
  assert.match(prompt, /A storm hits\./);
  assert.match(prompt, /Keep it wet\./);
  assert.match(prompt, /WHAT THE HEROES DO: "Sink the skiff on purpose"/);

  // Readers do not see a draft, cannot vote on it, and the tick does not publish it.
  let view = await story();
  assert.equal(view.chapters.length, 1);
  assert.equal(view.ballot, null);
  assert.equal(view.generating, true);
  assert.ok(!JSON.stringify(view).includes('Stub chapter 2'));
  assert.equal((await fetch(`${base}/api/vote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chapter: 2, option: 0 }) })).status, 409);
  assert.deepEqual((await (await fetch(`${base}/api/tick`, { method: 'POST' })).json()).dispatched, []);

  // Edit, reject a broken edit, publish.
  const edited = { ...draft.script, title: 'The Director Cut', panels: draft.script.panels.map(panel => ({ ...panel })) };
  assert.equal((await call('/api/admin/draft/save', { script: { ...edited, options: [] } })).status, 400);
  assert.equal((await call('/api/admin/draft/save', { script: edited })).status, 200);
  assert.equal((await call('/api/admin/draft/publish', {})).status, 200);
  view = await story();
  assert.equal(view.chapters[1].title, 'The Director Cut');
  assert.equal(view.chapters[1].chosen.by, 'director');
  assert.equal(view.ballot.chapter, 2);
  state = (await call('/api/admin/state')).body;
  assert.equal(state.story.nextNote, ''); // the one-off note is spent
  assert.equal(state.story.pollMinutes, 45);
  assert.ok(Date.parse(view.ballot.closesAt) - Date.now() > 40 * 60_000);
  assert.equal((await call('/api/admin/draft/publish', {})).status, 409);

  // Rewrite sends a draft back; pause stops ticks; sign-out ends the session.
  assert.equal((await call('/api/admin/generate', { option: 2 })).status, 200);
  await until(s => currentOf(s)?.n === 3 && currentOf(s).state === 'review', 'draft 3');
  assert.equal((await call('/api/admin/draft/rewrite', { note: 'More dread.' })).status, 200);
  state = await until(s => currentOf(s)?.state === 'review' && !s.jobRunning, 'rewritten draft 3');
  assert.equal(currentOf(state).directorNote, 'More dread.');
  assert.equal(currentOf(state).chosen.by, 'director');
  assert.equal((await call('/api/admin/pause', {})).status, 200);
  assert.equal((await call('/api/admin/state')).body.story.status, 'paused');
  assert.equal((await call('/api/admin/resume', {})).status, 200);
  assert.equal((await call('/api/admin/state')).body.story.status, 'running');
  // Turning approval off releases the waiting draft.
  assert.equal((await call('/api/admin/dials', { review: false })).status, 200);
  assert.equal((await story()).ballot.chapter, 3);
  assert.equal((await call('/api/admin/generate', { option: null })).status, 400);
  // The budget: once the ledger reaches it, the next tick pauses the story instead of spending.
  assert.equal((await call('/api/admin/dials', { budgetUsd: 0.01 })).status, 200);
  await fetch(`${base}/api/tick`, { method: 'POST' });
  state = (await call('/api/admin/state')).body;
  assert.equal(state.story.status, 'paused');
  assert.match(state.story.error, /budget/i);
  assert.equal((await call('/api/admin/dials', { budgetUsd: 50 })).status, 200);
  assert.equal((await call('/api/admin/resume', {})).status, 200);
  assert.equal((await call('/api/admin/state')).body.story.status, 'running');
  // Reset with a founding vote: the old story goes to the archive and stays readable, readers
  // vote on what the new one will be, the director closes the vote, and the world is built.
  await until(s => !s.jobRunning, 'idle before the reset');
  const oldTitle = (await story()).story.title, oldChapters = (await story()).chapters.length;
  const pollBefore = (await call('/api/admin/state')).body.story.pollMinutes;
  assert.equal((await call('/api/admin/restart', { mode: 'genesis', minutes: 0 })).status, 400);
  assert.equal((await call('/api/admin/restart', { mode: 'genesis', minutes: 77 })).status, 200);
  state = (await call('/api/admin/state')).body;
  assert.equal(state.story.status, 'genesis');
  assert.equal(state.genesis.questions.length, 13);
  assert.equal(state.genesis.minutes, 77);
  assert.equal(state.story.pollMinutes, pollBefore); // the dials carry over
  assert.equal(state.archive.length, 1);
  assert.equal(state.archive[0].title, oldTitle);
  const shelf = await (await fetch(`${base}/api/archive`)).json();
  const kept = await (await fetch(`${base}/api/archive/${shelf.stories[0].id}`)).json();
  assert.equal(kept.chapters.length, oldChapters);
  assert.equal(kept.story.status, 'archived');
  assert.equal(kept.ballot, null);
  assert.match(kept.chapters[0].panels[0].image.src, new RegExp(`^/media/${shelf.stories[0].id}/`));
  assert.equal((await fetch(base + kept.chapters[0].panels[0].image.src)).status, 200);
  assert.equal((await fetch(`${base}/api/archive/archive-00000000000000`)).status, 404);
  assert.equal((await fetch(`${base}/archive/${shelf.stories[0].id}`)).status, 200);
  // The reader page shows the ballot; a reader answers two questions and changes one answer.
  let page = await story();
  assert.equal(page.genesis.questions[0].id, 'genre');
  assert.equal(page.genesis.questions[1].id, 'era');
  assert.equal(page.chapters.length, 0);
  assert.match(await (await fetch(`${base}/`)).text(), /<title>Vote on the next story · Demoepos<\/title>/);
  const ballot = async (body, readerCookie) => {
    const response = await fetch(`${base}/api/vote`, { method: 'POST', headers: { 'content-type': 'application/json', ...(readerCookie ? { cookie: readerCookie } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json(), cookie: (response.headers.get('set-cookie') || '').split(';')[0] };
  };
  const one = await ballot({ genesis: 'era', option: 2, label: 'The age of steam' });
  assert.equal(one.status, 200);
  assert.equal(one.body.genesis.questions[1].myVote, 2);
  assert.equal((await ballot({ genesis: 'magic', option: 0 }, one.cookie)).status, 200);
  assert.equal((await ballot({ genesis: 'magic', option: 1 }, one.cookie)).body.genesis.questions[4].options[1].votes, 1);
  assert.equal((await ballot({ genesis: 'era', option: 2, label: 'Something else' }, one.cookie)).status, 409);
  assert.equal((await ballot({ genesis: 'nope', option: 0 }, one.cookie)).status, 400);
  assert.equal((await ballot({ genesis: 'era', option: 9 }, one.cookie)).status, 400);
  assert.equal((await ballot({ chapter: 1, option: 0 }, one.cookie)).status, 409); // no chapter poll during the founding vote
  // Readers' own ideas: a suggestion waits for the director, then becomes an option to vote on.
  const propose = async (body, readerCookie) => {
    const response = await fetch(`${base}/api/suggest`, { method: 'POST', headers: { 'content-type': 'application/json', ...(readerCookie ? { cookie: readerCookie } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  assert.ok(!JSON.stringify(await story()).includes('Drawn, not painted')); // the painter's notes on a style stay behind
  const idea = await propose({ genesis: 'style', label: 'Woodcut   print', detail: 'Thick carved black lines on cream paper, two colours only.' }, one.cookie);
  assert.equal(idea.status, 200);
  const artOf = view => view.genesis.questions.find(question => question.id === 'style');
  assert.deepEqual(artOf(idea.body).pending, ['Woodcut print']);
  assert.equal(artOf(await story()).options.length, 6); // nobody else sees it yet
  assert.deepEqual(artOf(await story()).pending, []);
  assert.equal((await propose({ genesis: 'style', label: 'woodcut print!' }, one.cookie)).status, 409); // already there
  assert.equal((await propose({ genesis: 'style', label: 'x' }, one.cookie)).status, 400);
  assert.equal((await propose({ genesis: 'nope', label: 'Something' }, one.cookie)).status, 400);
  await propose({ genesis: 'character', label: 'A one-eyed ship\'s cat', detail: 'Called Admiral. Trusts nobody.' }, one.cookie);
  await propose({ genesis: 'place', label: 'Spam spam spam', detail: 'buy now' }, one.cookie);
  await propose({ genesis: 'tone', label: 'Second thoughts', detail: 'approved, then removed' }, one.cookie);
  assert.equal((await propose({ genesis: 'tone', label: 'One too many' }, one.cookie)).status, 429); // four per reader
  state = (await call('/api/admin/state')).body;
  assert.deepEqual(state.genesis.suggestions.map(item => item.state), ['pending', 'pending', 'pending', 'pending']);
  assert.ok(!JSON.stringify(state.genesis.suggestions).includes(one.cookie.split('=')[1])); // not even the desk sees who
  const idOf = label => state.genesis.suggestions.find(item => item.label === label).id;
  assert.equal((await call('/api/admin/suggestion/approve', { id: idOf('Woodcut print') })).status, 200);
  assert.equal((await call('/api/admin/suggestion/approve', { id: idOf('A one-eyed ship\'s cat') })).status, 200);
  assert.equal((await call('/api/admin/suggestion/reject', { id: idOf('Spam spam spam') })).status, 200);
  assert.equal((await call('/api/admin/suggestion/approve', { id: idOf('Second thoughts') })).status, 200);
  assert.equal((await ballot({ genesis: 'tone', option: 4 }, one.cookie)).status, 200);
  assert.equal((await call('/api/admin/suggestion/reject', { id: idOf('Second thoughts') })).status, 200); // taken off again
  assert.equal((await call('/api/admin/suggestion/approve', { id: 'nope' })).status, 404);
  page = await story();
  assert.deepEqual(artOf(page).options[6], { label: 'Woodcut print', detail: 'Thick carved black lines on cream paper, two colours only.', votes: 0, reader: true });
  assert.equal(page.genesis.questions.find(question => question.id === 'place').options.length, 5);
  assert.equal(page.genesis.questions.find(question => question.id === 'tone').options[4].gone, true);
  assert.equal((await ballot({ genesis: 'tone', option: 4 }, one.cookie)).status, 400); // a removed option takes no votes
  assert.equal((await ballot({ genesis: 'style', option: 6, label: 'Woodcut print' }, one.cookie)).status, 200);
  assert.equal((await ballot({ genesis: 'character', option: 1 }, one.cookie)).status, 200);

  // Clearing cookies does not buy more votes: three readers per network address per question.
  const from = async (body, address) => {
    const response = await fetch(`${base}/api/vote`, { method: 'POST', headers: { 'content-type': 'application/json', ...(address ? { 'x-forwarded-for': address } : {}) }, body: JSON.stringify(body) });
    return response.status;
  };
  assert.deepEqual([await from({ genesis: 'place', option: 0 }), await from({ genesis: 'place', option: 0 }), await from({ genesis: 'place', option: 0 })], [200, 200, 200]);
  assert.equal(await from({ genesis: 'place', option: 0 }), 429);
  assert.equal(await from({ genesis: 'place', option: 0 }, '203.0.113.50, 127.0.0.1'), 429); // a forged first hop changes nothing
  assert.equal(await from({ genesis: 'place', option: 1 }, '198.51.100.20'), 200); // another network may
  assert.equal(await from({ genesis: 'physics', option: 0 }), 200); // the cap is per question
  assert.equal((await ballot({ genesis: 'era', option: 2 }, one.cookie)).status, 200); // a reader already counted can still change their answer
  assert.deepEqual((await story()).genesis.questions[2].options.map(option => option.votes), [3, 1, 0, 0, 0]);
  // And a script hammering the endpoint is cut off for the minute.
  const hammer = [];
  for (let i = 0; i < 83; i += 1) hammer.push(await from({ genesis: 'nope', option: 0 }, '192.0.2.77'));
  assert.deepEqual([hammer[0], hammer[79], hammer[80], hammer[82]], [400, 400, 429, 429]);

  // The clock has not run out, so a tick changes nothing; the director closes the vote.
  await fetch(`${base}/api/tick`, { method: 'POST' });
  assert.equal((await call('/api/admin/state')).body.genesis.closed, false);
  const chatsBefore = stub.calls.length;
  assert.equal((await call('/api/admin/genesis/close', {})).status, 200);
  // What comes out is a pitch, with the cast painted. Readers vote to run with it or roll again.
  state = await until(s => s.story.status === 'pitch' && !s.jobRunning, 'the first pitch');
  assert.equal(state.pitch.n, 1);
  assert.equal(state.pitch.needs, 0.5);
  assert.equal(state.story.title, 'The Brass Meridian');
  page = await story();
  assert.equal(page.pitch.n, 1);
  assert.match(page.pitch.sheet, /^\/media\/salt-lantern\/sheet-[0-9a-f]+\.(png|jpg)\?v=\d+$/);
  assert.equal(page.story.objective, 'Steal back the Meridian Clock before the Guild winds the city to a stop.');
  assert.equal(page.chapters.length, 0);
  assert.match(await (await fetch(`${base}/`)).text(), /run with it or roll again\?/);
  assert.equal((await ballot({ pitch: 'maybe' }, one.cookie)).status, 400);
  assert.equal((await ballot({ pitch: 'proceed' }, one.cookie)).body.pitch.myVote, 'proceed');
  assert.equal((await ballot({ pitch: 'reroll' }, one.cookie)).body.pitch.roll, 1); // changed their mind
  assert.equal((await ballot({ genesis: 'era', option: 0 }, one.cookie)).status, 409); // the founding vote is over
  // One vote, for rolling again: more than half, so the count orders a new pitch from the same choices.
  const beforeReroll = stub.calls.length;
  assert.equal((await call('/api/admin/pitch/count', {})).status, 200);
  state = await until(s => s.story.status === 'pitch' && s.pitch.n === 2 && !s.jobRunning, 'the second pitch');
  assert.equal(state.pitch.needs, 0.6); // rolling again is harder now
  assert.deepEqual(state.pitch.history.map(item => [item.n, item.decision, item.by, item.roll]), [[1, 'reroll', 'readers', 1]]);
  const second = stub.calls.slice(beforeReroll).find(call => /world-builder/.test(call.body.messages?.[0]?.content || ''));
  assert.match(second.body.messages[1].content, /THIS EARLIER PITCH FROM THE SAME CHOICES WAS TURNED DOWN[^]*"The Brass Meridian"/);
  assert.equal((await story()).pitch.total, 0); // a new pitch, a new vote
  // A tie is not enough to roll again on pitch 2 (it needs more than 60%); the director just runs with it.
  assert.equal((await call('/api/admin/pitch/proceed', {})).status, 200);
  state = await until(s => s.story.status === 'running' && currentOf(s)?.state === 'open', 'the founded story');
  assert.equal(state.pitch, null);
  assert.equal(state.story.title, 'The Brass Meridian');
  assert.equal(state.story.objective, 'Steal back the Meridian Clock before the Guild winds the city to a stop.');
  assert.equal(state.story.premise.find(item => item.title === 'The age').label, 'The age of steam');
  assert.equal(state.story.premise.find(item => item.title === 'Magic').label, 'Rare and costly');
  assert.notEqual(state.story.premise.find(item => item.title === 'The tone').label, 'Second thoughts'); // a removed option cannot win, even with the only vote
  assert.equal(state.story.premise.find(item => item.title === 'The company').by, 'chance'); // nobody answered it
  assert.equal(state.story.premise.find(item => item.title === 'The art').label, 'Woodcut print');
  assert.match(state.story.look, /^Woodcut print\. Thick carved black lines on cream paper, two colours only\. Ink and watercolour/);
  assert.deepEqual(state.story.premise.find(item => item.title === 'The opening'), { title: 'The opening', label: 'Set the scene first', by: 'default' }); // unanswered: backstory, not chance
  const made = stub.calls.slice(chatsBefore);
  const builder = made.find(call => /world-builder/.test(call.body.messages?.[0]?.content || ''));
  assert.match(builder.body.messages[1].content, /The age \(When does it happen\?\) The age of steam\./);
  assert.match(builder.body.messages[1].content, /A character \(Is there someone who must be in it\?\) A one-eyed ship's cat\. Called Admiral/);
  assert.match(builder.body.messages[0].content, /The choices ask for a particular character/);
  assert.match(builder.body.messages[0].content, /Do not describe the drawing style/);
  const narrator = made.find(call => /narrator of a /.test(call.body.messages?.[0]?.content || ''));
  assert.match(narrator.body.messages[1].content, /THE HEROES' OBJECTIVE: Steal back the Meridian Clock/);
  assert.match(narrator.body.messages[1].content, /RULES OF THIS WORLD[^]*Magic is rare and always costs the user a memory\./);
  assert.match(made.find(call => /Character model sheet/.test(call.body.prompt || '')).body.prompt, /clockwork heron/);
  assert.match(made.find(call => /Character model sheet/.test(call.body.prompt || '')).body.prompt, /Art style: Woodcut print\./);
  page = await story();
  assert.equal(page.genesis, null);
  assert.equal(page.story.objective, state.story.objective);
  assert.equal(page.story.premise.length, 13);
  assert.match(narrator.body.messages[1].content, /THE GENRE: [A-Z]/); // the genre won by chance and its playbook reaches the narrator
  assert.match(page.story.backstory, /sold the city its hours/);
  assert.match(narrator.body.messages[1].content, /BACKSTORY \(shown on the page before chapter 1\)[^]*This is the first chapter/);
  assert.equal((await ballot({ pitch: 'proceed' }, one.cookie)).status, 409); // and so is the pitch
  assert.ok((await call('/api/admin/state')).body.costs.recent.some(entry => entry.step === 'genesis' && entry.costUsd === 0.02));
  assert.ok(!JSON.stringify(page).includes('"look"')); // the painter's notes stay behind

  // A stranger's wrong keys lock out the stranger, not the director.
  for (let i = 0; i < 12; i += 1) await call('/api/admin/login', { name: 'tester', key: 'x' }, { 'x-forwarded-for': '203.0.113.9' });
  assert.equal((await call('/api/admin/login', { name: 'tester', key: KEY }, { 'x-forwarded-for': '203.0.113.9' })).status, 429);
  assert.equal((await call('/api/admin/login', { name: 'tester', key: KEY }, { 'x-forwarded-for': '198.51.100.7' })).status, 200);
  // The soundtrack: one music call, kept beside the pictures, offered to readers as story.audio.
  const scored = await call('/api/admin/soundtrack', { note: 'slow fiddle' });
  assert.equal(scored.status, 200, JSON.stringify(scored.body));
  const withAudio = await until(state => state.story.audio || state.story.audioError, 'the soundtrack');
  assert.equal(withAudio.story.audioError, null);
  assert.match(withAudio.story.audio.src, /^\/media\/salt-lantern\/theme-[0-9a-f]{6}\.wav$/);
  assert.equal((await story()).story.audio.src, withAudio.story.audio.src);
  const tune = await fetch(base + withAudio.story.audio.src);
  assert.equal(tune.headers.get('content-type'), 'audio/wav');
  assert.equal((await tune.arrayBuffer()).byteLength, 2044);
  assert.match(stub.calls.findLast(item => item.body.modalities).body.messages[0].content, /no vocals[^]*slow fiddle|slow fiddle[^]*no vocals/);
  // Roles: a reader account is no admin until the desk says so; then its own session opens the desk.
  {
    const post = (path, body, jar) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(jar ? { cookie: jar } : {}) }, body: JSON.stringify(body) });
    const made = await post('/api/account/register', { name: 'Ada', email: 'ada@example.test', password: 'a long password' });
    assert.equal(made.status, 200);
    const jar = made.headers.getSetCookie().map(item => item.split(';')[0]).join('; ');
    assert.equal((await fetch(`${base}/api/admin/state`, { headers: { cookie: jar } })).status, 403); // signed in, but no desk
    assert.equal((await call('/api/admin/role', { email: 'nobody@example.test', role: 'admin' })).status, 404);
    assert.equal((await call('/api/admin/role', { email: 'ada@example.test', role: 'owner' })).status, 400);
    assert.equal((await call('/api/admin/role', { email: 'Ada@Example.test', role: 'admin' })).body.role, 'admin');
    const asAda = await fetch(`${base}/api/admin/state`, { headers: { cookie: jar } });
    assert.equal(asAda.status, 200);
    const seen = await asAda.json();
    assert.equal(seen.admin, 'Ada');
    assert.deepEqual(seen.admins, [{ name: 'tester', username: 'tester', email: null, roles: ['owner', 'reader'] }, { name: 'Ada', username: null, email: 'ada@example.test', roles: ['admin', 'reader'] }]);
    assert.equal((await post('/api/admin/role', { email: 'ada@example.test', role: 'reader' }, jar)).status, 403); // an admin directs the story but does not hand out roles
    assert.equal((await (await fetch(`${base}/api/me`, { headers: { cookie: jar } })).json()).user.role, 'admin');
    assert.equal((await post('/api/admin/dials', {}, jar)).status, 200);
    assert.equal((await call('/api/admin/role', { email: 'ada@example.test', role: 'reader' })).status, 200);
    assert.equal((await fetch(`${base}/api/admin/state`, { headers: { cookie: jar } })).status, 403);
  }
  // The director drags lettering into place: one pair per caption and line, kept with the panel.
  {
    const now = (await call('/api/admin/state')).body, n = now.story.current, first = now.chapters.find(chapter => chapter.n === n).script.panels[0];
    const pieces = (first.caption ? 1 : 0) + first.lines.length;
    const spots = Array.from({ length: pieces }, (_, i) => [0.1 * i, -0.05]);
    assert.equal((await call('/api/admin/letters', { chapter: n, panel: 0, spots: spots.slice(1) })).status, pieces > 1 || pieces === 1 ? 400 : 200);
    assert.equal((await call('/api/admin/letters', { chapter: n, panel: 0, spots })).status, 200);
    assert.equal((await call('/api/admin/letters', { chapter: n, panel: 9, spots })).status, 400);
    // ...and sets the moving effect on a panel, which readers then get with the chapter.
    assert.equal((await call('/api/admin/effect', { chapter: n, panel: 0, effect: 'lasers' })).status, 400);
    assert.equal((await call('/api/admin/effect', { chapter: n, panel: 0, effect: 'rain' })).status, 200);
    assert.equal((await (await fetch(`${base}/api/story`)).json()).chapters.find(item => item.n === n).panels[0].fx.kind, 'rain');
    // magic sparks keep the colour they are painted in and the way they burst
    assert.equal((await call('/api/admin/effect', { chapter: n, panel: 0, effect: 'sparks', at: [0.6, 0.4], color: '#B060FF', to: [0.3, 0.3] })).status, 200);
    assert.deepEqual((await (await fetch(`${base}/api/story`)).json()).chapters.find(item => item.n === n).panels[0].fx, { kind: 'sparks', at: [0.6, 0.4], wind: null, color: '#b060ff', to: [0.3, 0.3] });
    // sparks with no spot to come from are never drawn from the middle of the picture
    assert.equal((await call('/api/admin/effect', { chapter: n, panel: 0, effect: 'sparks' })).status, 200);
    assert.notEqual((await (await fetch(`${base}/api/story`)).json()).chapters.find(item => item.n === n).panels[0].fx?.kind, 'sparks');
    assert.equal((await call('/api/admin/effect', { chapter: n, panel: 0, effect: 'rain', color: 'purple' })).status, 200);
    assert.equal((await (await fetch(`${base}/api/story`)).json()).chapters.find(item => item.n === n).panels[0].fx.color, undefined);
    const shown = (await call('/api/admin/state')).body.chapters.find(chapter => chapter.n === n).script.panels[0].placed;
    assert.deepEqual(shown, spots);
    assert.equal((await call('/api/admin/letters', { chapter: n, panel: 0, spots: null })).status, 200);
  }
  // Character sheets for a story under way: one text call, looks rewritten, cast picture repainted.
  assert.equal((await call('/api/admin/state')).body.story.cast[0].sheet.abilities.nerve, 18); // built with the story, scores kept in range
  assert.equal((await call('/api/admin/cast/sheets', { note: 'Ines is a woman' })).status, 200);
  const sheeted = await until(state => state.story.cast[0].sheet?.abilities.strength === 15 && !state.jobRunning, 'the character sheets');
  assert.equal(sheeted.story.cast[0].sheet.abilities.strength, 15);
  assert.match(sheeted.story.cast[0].look, /^A woman of thirty/);
  assert.deepEqual(sheeted.story.cast[1].sheet.skills, [{ name: 'Rowing', level: 'expert' }, { name: 'Knots', level: 'trained' }]);
  assert.match(stub.calls.findLast(item => /You write character sheets/.test(item.body.messages?.[0]?.content || '')).body.messages[1].content, /Ines is a woman/);
  assert.equal((await story()).story.cast[1].sheet.kind, 'clockwork heron');
  // A custom domain: the edge keeps its own Host and passes the visitor's along.
  assert.equal((await call('/api/admin/dials', {}, { origin: 'https://story.example', 'x-forwarded-host': 'story.example' })).status, 200);
  assert.equal((await call('/api/admin/dials', {}, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('/api/admin/dials', {}, { origin: 'null' })).status, 403);
  assert.equal((await call('/api/admin/logout', {})).status, 200);
  assert.equal((await call('/api/admin/state')).status, 401);
  console.log('ok: admin');
} finally {
  server.close();
  stub.close();
  rmSync(dataDir, { recursive: true, force: true });
  await database.stop();
}
