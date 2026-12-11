// What each picture must show: the writer lists it per panel, the painter is told, the picture
// check looks for every item, and a picture that misses one is painted again with the reason.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStub } from './stub-openrouter.mjs';

const stub = await startStub({ mustMiss: n => n === 1 }); // the first picture checked misses an item
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-must-'));
Object.assign(process.env, { DATA_DIR: dataDir, OPENROUTER_API_KEY: 'k', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60', POLL_STYLE: 'decision', FOUNDING_OPTIONS: 'fixed', HERO_PICKS: 'off' });
const { createServer } = await import('../server/server.mjs');
const { validateScript, cleanChecks } = await import('../server/engine.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const system = pattern => stub.calls.filter(item => pattern.test(item.body.messages?.[0]?.content || ''));
try {
  // The writer must give each panel a list; a director's edit need not.
  const panels = ['wide', 'medium', 'close'].map(size => ({ picture: 'Mara and Odo at the gate, waiting.', shot: { size }, caption: 'Mara and Odo reach the gate.', lines: [] }));
  const sample = { title: 't', recap: 'r', dilemma: 'The guard wants a name. Who does Mara say she is?', panels, options: [{ label: 'Give her real name', detail: 'Honest and quick, but the guard may know it.' }, { label: 'Lie about it', detail: 'It may pass, but liars get searched here.' }] };
  assert.throws(() => validateScript(sample, { strict: true, cast: ['Mara', 'Odo'], known: 'Mara Odo' }), /panel 1: "must" is empty/);
  assert.equal(validateScript(sample).panels[0].must.length, 0);
  assert.deepEqual(validateScript({ ...sample, panels: panels.map(panel => ({ ...panel, must: ['  Mara is   tense. ', '', 'x'.repeat(300)] })) }).panels[0].must.map(item => item.length), [14, 160]);
  assert.deepEqual(cleanChecks([{ item: 'The gnome is not visible.', shown: false, why: 'it sits on the snow' }, { item: 'Fine.', shown: true }, null]), ['Not shown: The gnome is not visible. (the picture shows: it sits on the snow)']);

  await fetch(`${base}/api/tick`, { method: 'POST' });
  for (let i = 0; i < 400 && !(await (await fetch(`${base}/api/story`)).json()).ballot; i += 1) await new Promise(resolve => setTimeout(resolve, 25));
  assert.match(system(/You are the narrator/)[0].body.messages[0].content, /WHAT EACH PICTURE MUST SHOW[^]*NOT visible[^]*being chased, they look it[^]*Traces that show where someone came from/);
  const paints = stub.calls.filter(item => item.path.endsWith('/images') && /One panel of a comic/.test(item.body.prompt)).map(item => item.body.prompt);
  assert.match(paints[0], /MUST BE PLAIN IN THE PICTURE[^\n]*\n- Mara and Odo sit in one small skiff beside the bell tower\.\n- The lantern glows blue in Mara's lap\./);
  assert.match(paints[0], /Physical states and gags are drawn so they read at a glance/);
  // The check is asked about each item; the miss sends panel 1 back, with the reason and no talk of hands.
  const looks = stub.calls.filter(item => /inspect one comic illustration/.test(item.body.messages?.[0]?.content || ''));
  assert.match(looks[0].body.messages[1].content[0].text, /It MUST plainly show \(check each\): \n1\. Mara and Odo sit in one small skiff/);
  assert.equal(paints.length, 4); // panel 1 twice, panels 2 and 3 once
  assert.match(paints[1], /thrown away for these mistakes, so avoid them: Not shown: Mara and Odo sit in one small skiff beside the bell tower\. \(the picture shows: Odo stands on the tower steps\)\. Make every point of the MUST BE PLAIN list unmistakable/);
  assert.doesNotMatch(paints[1], /both hands of each person/);
  console.log('ok: must');
} finally {
  server.close(); stub.close(); rmSync(dataDir, { recursive: true, force: true });
}
process.exit(0);
