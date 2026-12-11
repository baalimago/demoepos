// The lean pipeline (v2): one course call, the narrator, one editor; paint, a cheap look at a short
// must list, and a miss is fixed by editing that picture, not by a fresh repaint.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStub } from './stub-openrouter.mjs';

const stub = await startStub({ mustMiss: n => n === 1 }); // the first picture checked misses an item
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-lean-'));
Object.assign(process.env, { DATA_DIR: dataDir, OPENROUTER_API_KEY: 'k', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60', POLL_STYLE: 'decision', FOUNDING_OPTIONS: 'fixed', HERO_PICKS: 'off', PIPELINE: 'lean' });
const { createServer } = await import('../server/server.mjs');
const { CHEAP_MODEL, applyEdits } = await import('../server/lean.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const system = pattern => stub.calls.filter(item => pattern.test(item.body.messages?.[0]?.content || ''));
try {
  await fetch(`${base}/api/tick`, { method: 'POST' });
  let story;
  for (let i = 0; i < 400 && !(story = await (await fetch(`${base}/api/story`)).json()).ballot; i += 1) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(story.ballot, 'chapter 1 is published with a poll');

  // Text: one course call on the cheap model, no judge, no sceptic, no logic editor, no shot checker, one editor.
  const course = system(/You plan one chapter/);
  assert.equal(course.length, 1);
  assert.equal(course[0].body.model, CHEAP_MODEL);
  assert.match(course[0].body.messages[0].content, /then pick the one that would most plausibly happen/);
  for (const gone of [/judge of realism/, /sceptical, practical reader/, /You are the logic editor/, /You are the shot checker/]) assert.equal(system(gone).length, 0, String(gone));
  assert.equal(system(/You are the narrator/).length, 1);
  const editor = system(/You are the editor of a community-voted comic/);
  assert.equal(editor.length, 1);
  assert.match(editor[0].body.messages[1].content, /PANEL 3[^]*must:/);

  // The editor's fix reached the page, and no panel keeps more than 3 must items.
  const chapter = story.chapters.at(-1);
  assert.equal(chapter.panels[2].caption, 'Odo stops rowing to listen for the cutter.');

  // Pictures: looks run on the cheap model without reasoning; the miss on panel 1 is fixed by an edit
  // of that picture (sent back as the first reference) with only the failed item named.
  const looks = system(/inspect one comic illustration/);
  assert.ok(looks.every(look => look.body.model === CHEAP_MODEL && !look.body.reasoning));
  assert.equal(looks.length, 4); // 3 panels + 1 edit
  assert.match(looks[0].body.messages[1].content[0].text, /It MUST plainly show \(check each\): \n1\. Mara and Odo sit in one small skiff/);
  assert.doesNotMatch(looks[0].body.messages[1].content[0].text, /\n3\. /);
  const images = stub.calls.filter(item => item.path.endsWith('/images'));
  const edits = images.filter(item => /Edit the FIRST attached image/.test(item.body.prompt));
  assert.equal(edits.length, 1);
  assert.match(edits[0].body.prompt, /- Not shown: Mara and Odo sit in one small skiff beside the bell tower\. \(the picture shows: Odo stands on the tower steps\)/);
  assert.ok(edits[0].body.input_references.length >= 1);
  assert.equal(images.filter(item => /One panel of a comic/.test(item.body.prompt)).length, 3); // one fresh paint per panel

  // applyEdits keeps speakers and option counts; a must list is cut to 3.
  const script = { title: 't', panels: [{ caption: 'a', lines: [{ speaker: 'Mara', text: 'Hi' }], picture: 'p', must: ['1', '2', '3', '4', '5'] }], questions: [{ about: 'x', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }] }] };
  applyEdits(script, { panels: [{ n: 1, problems: ['p'], lines: [{ speaker: 'Stranger', text: 'Boo' }] }], questions: [{ n: 1, options: ['A', 'B'] }] });
  assert.deepEqual(script.panels[0].lines, [{ speaker: 'Mara', text: 'Hi' }]);
  assert.equal(script.panels[0].must.length, 3);
  assert.equal(script.questions[0].options.length, 3);
  console.log('ok: lean');
} finally {
  server.close(); stub.close(); rmSync(dataDir, { recursive: true, force: true });
}
process.exit(0);
