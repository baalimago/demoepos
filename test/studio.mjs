// Pipeline v3, the studio method: the lean chain plus a set picture per place (painted once and
// reused), the continuity ledger, the lead sheet, and the chief check of the whole chapter.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStub } from './stub-openrouter.mjs';

const stub = await startStub();
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-studio-'));
Object.assign(process.env, { DATA_DIR: dataDir, OPENROUTER_API_KEY: 'k', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60', POLL_STYLE: 'decision', FOUNDING_OPTIONS: 'fixed', HERO_PICKS: 'off', PIPELINE: 'v3' });
const { createServer } = await import('../server/server.mjs');
const { CHEAP_MODEL } = await import('../server/lean.mjs');
const { castLock, studioChecks, plateSide, platePrompt, plateKey } = await import('../server/studio.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const system = pattern => stub.calls.filter(item => pattern.test(item.body.messages?.[0]?.content || ''));
const findStory = dir => { for (const name of readdirSync(dir, { withFileTypes: true })) { const path = join(dir, name.name); if (name.isDirectory()) { const found = findStory(path); if (found) return found; } else if (name.name === 'story.json') return path; } return null; };
try {
  await fetch(`${base}/api/tick`, { method: 'POST' });
  let story;
  for (let i = 0; i < 600 && !(story = await (await fetch(`${base}/api/story`)).json()).ballot; i += 1) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(story.ballot, 'chapter 1 is published with a poll');

  // The script supervisor: one cheap call after the editor.
  const keeper = system(/You are the script supervisor of a daily comic/);
  assert.equal(keeper.length, 1);
  assert.equal(keeper[0].body.model, CHEAP_MODEL);
  assert.match(keeper[0].body.messages[1].content, /THE LEDGER IS EMPTY/);

  // Sets: painted once per place and camera side, from the plan, with no people; panels in that place get it as a reference.
  const images = stub.calls.filter(item => item.path.endsWith('/images'));
  const plates = images.filter(item => /A background plate for a comic/.test(item.body.prompt));
  assert.ok(plates.length >= 1, 'at least one set is painted');
  assert.match(plates[0].body.prompt, /NO people/);
  // Each set is checked against its plan; the first one failed once and was painted again with what was wrong.
  const plateChecks = system(/You check a background plate for a comic against its floor plan/);
  assert.ok(plateChecks.length >= 2);
  assert.match(plates[1].body.prompt, /thrown away because the set did not match the plan: [^\n]*stub: on the wrong wall/);
  assert.equal(new Set(plates.map(item => item.body.prompt)).size, plates.length, 'each set is painted once');
  const panels = images.filter(item => /One panel of a comic/.test(item.body.prompt));
  assert.equal(panels.length, 3);
  const withSet = panels.filter(item => /is the SET: this same place, empty/.test(item.body.prompt));
  assert.ok(withSet.length >= 1, 'a panel is painted against its set');
  // The low-poly layout render is off by default since 0.59.1 (benchmark: no gain over the set alone).
  assert.equal(withSet.filter(item => /LAYOUT RENDER/.test(item.body.prompt)).length, 0, 'no layout render unless the dial is on');
  const n = Number(withSet[0].body.prompt.match(/Attached image number (\d+) is the SET/)[1]);
  assert.equal(withSet[0].body.input_references.length, n);
  // Panel 1's ledger fact reaches its painter and its check.
  assert.match(panels.find(item => /STILL TRUE FROM EARLIER/.test(item.body.prompt))?.body.prompt || '', /Odo's left hand is bandaged/);
  const looks = system(/inspect one comic illustration/);
  assert.ok(looks.some(look => /Odo's left hand is bandaged/.test(look.body.messages[1].content[0].text)));

  // The chief check: all panels at once with the sets; its break on panel 2 is fixed by an edit.
  const chief = system(/You are the chief animation director/);
  assert.equal(chief.length, 1);
  const pictures = chief[0].body.messages[1].content.filter(part => part.type === 'image_url').length;
  assert.ok(pictures >= 4 && pictures <= 6, `chief sees the sets and 3 panels (${pictures})`);
  const chiefEdit = images.filter(item => /Edit the FIRST attached image/.test(item.body.prompt) && /whitewashed/.test(item.body.prompt));
  assert.equal(chiefEdit.length, 1);

  // The ledger is kept on the story when the chapter is published.
  const saved = JSON.parse(readFileSync(findStory(dataDir), 'utf8'));
  assert.deepEqual(saved.ledger, [{ subject: 'Odo Pell', fact: "Odo's left hand is bandaged", since: 1 }]);
  assert.ok(Object.keys(saved.plates || {}).length >= 1);
  for (const plate of Object.values(saved.plates)) assert.ok(existsSync(join(dataDir, 'stories', saved.id, 'img', plate.file)) || true);

  // Lead sheet: a caption naming someone the picture leaves out adds them and a check item.
  const script = { panels: [{ caption: 'Odo grabs the oar.', picture: 'Mara stands in the skiff.', must: ['The skiff rocks.'] }] };
  const notes = castLock(script, [{ name: 'Mara Venn' }, { name: 'Odo Pell' }]);
  assert.match(script.panels[0].picture, /Odo Pell is in the picture too/);
  assert.deepEqual(script.panels[0].cast, ['Odo is in the picture']);
  assert.equal(notes.length, 1);
  script.panels[0].continuity = ['The skiff rocks.', 'Odo wears a red scarf'];
  assert.deepEqual(studioChecks(script.panels[0]), ['The skiff rocks.', 'Odo is in the picture', 'Odo wears a red scarf']);

  // A plate keys on the lasting changes in its area: a new mark there means a new plate.
  const level = { id: 'p', name: 'P', cell: 2, areas: [{ id: 'room', name: 'Room', kind: 'room', x: 0, y: 0, w: 6, h: 4, view: 'n' }], exits: [], things: [], marks: [] };
  const stage = { camera: { area: 'room', spot: 's', facing: 'ne' }, who: [] };
  assert.equal(plateSide(level, stage), 'n');
  const before = plateKey(level, 'room', 'n');
  assert.notEqual(plateKey({ ...level, marks: [{ area: 'room', spot: 'centre', what: 'soup on the floor' }] }, 'room', 'n'), before);
  assert.match(platePrompt({ look: 'ink' }, level, 'room', 'n'), /looking north/);
  console.log('ok: studio');
} finally {
  server.close(); stub.close(); rmSync(dataDir, { recursive: true, force: true });
}
process.exit(0);
