// A stand-in for OpenRouter, for tests and for looking at the page locally without spending.
// Speaks just enough of /chat/completions and /images. `fail` makes chosen calls fail.
import http from 'node:http';
import zlib from 'node:zlib';
import encodeJpeg from '../server/vendor/jpeg-encoder.cjs';

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) { crc ^= byte; for (let k = 0; k < 8; k += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
  return ~crc >>> 0;
}
function chunk(type, data) {
  const head = Buffer.alloc(4); head.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, tail]);
}
// A 640x360 PNG: sea-to-lamp gradient with a few shapes, different per seed.
// A 1344x768 JPEG (a little taller than 16:9), for the crop-and-resize path.
export function jpeg(seed = 1) {
  const w = 1344, h = 768, data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i += 1) { const x = i % w, y = (i / w) | 0; data[i * 4] = 40 + (y >> 2) + (seed * 9) % 60; data[i * 4 + 1] = y > 500 ? 120 : 60; data[i * 4 + 2] = 110 + (x >> 4); data[i * 4 + 3] = 255; }
  return encodeJpeg({ data, width: w, height: h }, 80).data;
}

export function png(seed = 1) {
  const w = 640, h = 360, raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * (w * 3 + 1) + 1 + x * 3;
      const sun = Math.hypot(x - (120 + seed * 97) % w, y - 110) < 46;
      const tower = x > 420 && x < 470 && y > 90 + (seed * 13) % 60;
      const sea = y > 250 + 8 * Math.sin((x + seed * 40) / 30);
      raw[i] = sun ? 255 : tower ? 20 : sea ? 20 : 30 + (y >> 1) + ((seed * 20) % 60);
      raw[i + 1] = sun ? 200 : tower ? 30 : sea ? 110 + (x >> 4) : 60 + (y >> 2);
      raw[i + 2] = sun ? 90 : tower ? 45 : sea ? 130 : 110 + (x >> 3);
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// anatomy(n, calls): whether the n-th look (from 1) reports a three-armed Mara.
// A small catalogue in OpenRouter's shapes (GET /models and GET /images/models), served when
// `catalogue` is on. Without it the catalogue cannot be read, as from a server with no network.
const TEXT_MODELS = [
  { id: 'google/gemini-4-neon', name: 'Gemini 4 Neon', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, pricing: { prompt: '0.000003', completion: '0.000015' } },
  { id: 'tiny/judge-mini', name: 'Judge Mini', architecture: { input_modalities: ['text'], output_modalities: ['text'] }, pricing: { prompt: '0.0000001', completion: '0.0000004' } },
  { id: 'google/gemini-nano-banana-3', name: 'Nano Banana 3', architecture: { input_modalities: ['text', 'image'], output_modalities: ['image', 'text'] }, pricing: { prompt: '0.0000015', completion: '0.0000075' } },
  { id: 'google/lyria-3-clip-preview', name: 'Lyria 3', architecture: { input_modalities: ['text'], output_modalities: ['text', 'audio'] }, pricing: { prompt: '0', completion: '0' } },
];
const IMAGE_MODELS = [
  { id: 'openai/gpt-image-2', name: 'GPT Image 2', supported_parameters: { quality: { type: 'enum', values: ['auto', 'low', 'medium', 'high'] }, output_format: { type: 'enum', values: ['png', 'jpeg', 'webp'] }, output_compression: { type: 'range', min: 0, max: 100 }, aspect_ratio: { type: 'enum', values: ['16:9', '4:5', '3:2'] }, input_references: { type: 'range', min: 0, max: 16 } } },
  { id: 'google/gemini-nano-banana-3', name: 'Nano Banana 3', supported_parameters: { resolution: { type: 'enum', values: ['1K', '2K', '4K'] }, aspect_ratio: { type: 'enum', values: ['16:9', '4:5', '3:2'] }, n: { type: 'range', min: 1, max: 1 }, input_references: { type: 'range', min: 0, max: 14 } } },
  { id: 'recraft/recraft-v2', name: 'Recraft V2', supported_parameters: { aspect_ratio: { type: 'enum', values: ['16:9', '4:5', '3:2'] } } },
];

export function startStub({ batchFail = false, fail = () => false, anatomy = () => false, creature = false, catalogue = false, stagingJump = false, badPlan = false, mustMiss = () => false } = {}) {
  const calls = [];
  const batches = new Map();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const reply = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
    // The Batch API (https://openrouter.ai/docs/guides/features/batch-api): a batch is answered
    // by sending each request to this stub's own chat endpoint; it reads "in_progress" on the
    // first look and "completed" after that. batchFail: the batch fails instead.
    const batchMatch = req.url.match(/\/batches\/([\w-]+)$/);
    if (req.method === 'GET' && batchMatch) {
      const batch = batches.get(batchMatch[1]);
      if (!batch) return reply(404, { error: { message: 'stub: no such batch' } });
      batch.looks += 1;
      if (batchFail) return reply(200, { id: batch.id, status: 'failed', error: { message: 'stub: batch failed' } });
      if (batch.looks < 2) return reply(200, { id: batch.id, status: 'in_progress', results: null, usage: null });
      return reply(200, { id: batch.id, status: 'completed', request_counts: { total: 1, completed: 1, failed: 0 }, results: batch.results, usage: { cost: batch.results.reduce((sum, item) => sum + (item.response?.body?.usage?.cost || 0), 0) / 2 } });
    }
    if (req.method === 'DELETE' && batchMatch) { batches.delete(batchMatch[1]); return reply(200, { deleted: true }); }
    if (req.method === 'GET') {
      if (catalogue && req.url.endsWith('/images/models')) return reply(200, { data: IMAGE_MODELS });
      if (catalogue && req.url.endsWith('/models')) return reply(200, { data: TEXT_MODELS });
      return reply(404, { error: { message: 'stub: unknown path' } });
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const call = { path: req.url, body, auth: req.headers.authorization, ...(req.headers['x-batch'] ? { batched: true } : {}) };
    calls.push(call);
    if (fail(call, calls)) return reply(502, { error: { message: 'stub: forced failure' } });
    if (req.url.endsWith('/batches')) {
      const id = `batch_${batches.size + 1}_${Date.now()}`;
      const results = [];
      for (const item of body.requests || []) {
        const answered = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-batch': '1' }, body: JSON.stringify(item.body) });
        const json = await answered.json();
        results.push({ id: `res_${id}`, custom_id: item.custom_id, response: { status_code: answered.status, body: { ...json, id: `gen-batch-${id}`, usage: { ...(json.usage || {}), cost: (json.usage?.cost || 0) / 2 } } }, error: null });
      }
      batches.set(id, { id, looks: 0, results, body });
      return reply(202, { id, status: 'validating', request_counts: { total: results.length, completed: 0, failed: 0 }, results: null, usage: null });
    }
    if (req.url.endsWith('/chat/completions')) {
      if (/inspect one comic illustration/.test(body.messages[0].content)) {
        const looks = calls.filter(c => /inspect one comic illustration/.test(c.body.messages?.[0]?.content || '')).length;
        const flawed = anatomy(looks, calls);
        const missed = mustMiss(looks, calls) && /MUST plainly show/.test(body.messages[1].content[0].text);
        // The stub picture: a sun top-left-ish, a tower on the right. Pretend Mara's face is top-left.
        return reply(200, { model: body.model, choices: [{ message: { content: JSON.stringify({ subjects: [
          { name: 'Mara Venn', kind: 'face', box: [0.05, 0.08, 0.2, 0.34] },
          { name: 'Mara Venn', kind: 'figure', box: [0.03, 0.08, 0.25, 0.9] },
          { name: 'Odo Pell', kind: 'face', box: [650, 300, 740, 480] },
          { name: 'junk', kind: 'face', box: ['a', 0, 1, 1] },
        ], people: [{ name: 'Mara Venn', arms: flawed ? 3 : 2, hands: 2, legs: 2, heads: 1 }], problems: [], checks: missed ? [{ item: 'Mara and Odo sit in one small skiff beside the bell tower.', shown: false, why: 'Odo stands on the tower steps' }, { item: 'The lantern glows blue.', shown: true }] : [] }) } }], usage: { cost: 0.002 } });
      }
      if (/You are the script supervisor of a daily comic/.test(body.messages[0].content)) {
        const verdict = { panels: [{ n: 1, true: ["Odo's left hand is bandaged"] }, { n: 2, true: [] }], ledger: [{ subject: 'Odo Pell', fact: "Odo's left hand is bandaged", since: 1 }] };
        return reply(200, { id: 'gen-keep', model: body.model, choices: [{ message: { content: JSON.stringify(verdict) } }], usage: { prompt_tokens: 600, completion_tokens: 80, total_tokens: 680, cost: 0.0004 } });
      }
      if (/You are the chief animation director of a comic/.test(body.messages[0].content)) {
        const chiefs = calls.filter(c => /chief animation director/.test(c.body.messages?.[0]?.content || '')).length;
        const verdict = { panels: [{ n: 1, breaks: [] }, { n: 2, breaks: chiefs === 1 ? ['The tower is grey stone here but whitewashed in its set; make it whitewashed.'] : [] }, { n: 3, breaks: [] }] };
        return reply(200, { id: 'gen-chief', model: body.model, choices: [{ message: { content: JSON.stringify(verdict) } }], usage: { prompt_tokens: 3000, completion_tokens: 80, total_tokens: 3080, cost: 0.004 } });
      }
      if (/You check a background plate for a comic against its floor plan/.test(body.messages[0].content)) {
        // The first set ever checked fails its first statement once; every later check passes.
        const tries = calls.filter(c => /You check a background plate/.test(c.body.messages?.[0]?.content || '')).length;
        const text = typeof body.messages[1].content === 'string' ? body.messages[1].content : body.messages[1].content.map(part => part.text || '').join('\n');
        const count = (text.match(/^\d+\. /gm) || []).length;
        const verdict = { results: Array.from({ length: count }, (_, i) => ({ n: i + 1, shown: !(tries === 1 && i === 0), why: tries === 1 && i === 0 ? 'stub: on the wrong wall' : 'stub: seen' })) };
        return reply(200, { id: 'gen-platecheck', model: body.model, choices: [{ message: { content: JSON.stringify(verdict) } }], usage: { prompt_tokens: 900, completion_tokens: 60, total_tokens: 960, cost: 0.002 } });
      }
      if (/strict continuity checker of a comic/.test(body.messages[0].content)) {
        // The benchmark judge: every statement holds but the second, and one break between panels.
        const count = (body.messages[1].content[0].text.match(/^\d+\. /gm) || []).length;
        const verdict = { checks: Array.from({ length: count }, (_, i) => ({ n: i + 1, shown: i !== 1, why: i === 1 ? 'stub: not there' : 'stub: seen' })), breaks: ['stub: the door moved'] };
        return reply(200, { id: 'gen-judge', model: body.model, choices: [{ message: { content: JSON.stringify(verdict) } }], usage: { prompt_tokens: 900, completion_tokens: 120, total_tokens: 1020, cost: 0.003 } });
      }
      // The writers' room (server/novel.mjs).
      if (/You are the head writer of a long serial novel/.test(body.messages[0].content)) {
        const bible = {
          title: 'The Weighing House', blurb: 'Ines Var weighs saffron and secrets in a river town sealed by floods.', premise: 'Ines is framed for the steward\'s death.', theme: 'Can a liar tell the truth that matters?',
          world: { setting: 'A river town under jungle canopy.', rules: ['Magic trades heat.', 'Iron stops magic.', 'No guns.', 'The river closes in the rains.'], home: [{ name: 'The Weighing House', what: 'An apothecary.', who: 'Ines.' }], public: 'The baron rules.', hidden: 'The steward skims.' },
          cast: [{ name: 'Ines Var', age: 44, role: 'lead', look: 'A woman of forty-four, lean, grey braid, indigo-stained thumb.', voice: 'Short.', life: 'Sells herbs from a barge.', want: 'Pay her debt.', need: 'Trust.', wound: 'A lost child.', lie: 'Nobody helps.', secret: 'A forged licence.', gifts: 'Poisons.', flaws: 'Pride.', first: 'Weighing saffron for a cheating merchant.' }],
          bonds: [], people: [{ name: 'Oro', who: 'The ferryman.' }], truth: 'The steward poisoned himself by mistake.',
          causes: [1, 2, 3, 4].map(i => ({ fact: `Fact ${i}`, why: ['a', 'b', 'c', 'd', 'e'] })),
          threads: [{ name: 'Debt', kind: 'character', what: 'Ines owes.', length: '20' }], parts: [{ title: 'One', what: 'The town.', chapters: 20 }],
          outline: [1, 2, 3].map(n => ({ n, pov: 'Ines Var', title: `Beat ${n}`, beat: 'Something.', reader_learns: 'A thing.', introduces: [] })),
        };
        return reply(200, { id: 'gen-nbible', model: body.model, choices: [{ message: { content: JSON.stringify(bible) } }], usage: { cost: 0.03 } });
      }
      if (/sharp, sceptical reader and a continuity editor/.test(body.messages[0].content)) return reply(200, { id: 'gen-naudit', model: body.model, choices: [{ message: { content: JSON.stringify({ problems: [] }) } }], usage: { cost: 0.01 } });
      if (/You are the novelist writing a long serial novel/.test(body.messages[0].content)) {
        const prose = Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1}. ` + 'Ines weighed the saffron twice and did not like the answer. '.repeat(20)).join('\n\n');
        return reply(200, { id: 'gen-nchapter', model: body.model, choices: [{ message: { content: `The Scale\n\n${prose}` } }], usage: { cost: 0.02 } });
      }
      if (/You are the editor of a serial novel/.test(body.messages[0].content)) return reply(200, { id: 'gen-nedit', model: body.model, choices: [{ message: { content: JSON.stringify({ verdict: 'keep', strengths: ['voice'], notes: [] }) } }], usage: { cost: 0.002 } });
      if (/You check the pages of an illustrated book against the chapter/.test(body.messages[0].content)) {
        const problems = [{ page: 2, problem: 'stub: the merchant reads as arriving, not leaving', field: 'text', fix: 'The merchant turned his back and walked away along the pier.' }];
        return reply(200, { id: 'gen-ncut', model: body.model, choices: [{ message: { content: JSON.stringify({ problems }) } }], usage: { cost: 0.003 } });
      }
      if (/You are the cartographer of a long serial novel/.test(body.messages[0].content)) {
        const first = /THE MAP SO FAR: empty/.test(body.messages[1].content);
        const map = first
          ? { maps: [{ id: 'region', name: 'The Delta', km: 40 }, { id: 'saltgate', name: 'Saltgate', km: 1.2 }], places: [{ id: 'saltgate', name: 'Saltgate', kind: 'town', map: 'region', x: 50, y: 50 }, { id: 'weighing-house', name: 'The Weighing House', kind: 'hall', map: 'saltgate', x: 40, y: 60, note: 'where spice is weighed' }, { id: 'quay', name: 'The Quay', kind: 'dock', map: 'saltgate', x: 70, y: 80 }, { id: 'hidden-cellar', name: 'The Cellar of Debts', kind: 'cave', map: 'saltgate', x: 20, y: 20 }], lines: [{ id: 'quay-lane', name: 'Quay Lane', kind: 'lane', map: 'saltgate', from: 'weighing-house', to: 'quay', points: [], time: 'five minutes' }], areas: [{ id: 'river', name: 'The Brown River', kind: 'water', map: 'saltgate', x: 80, y: 95, rx: 30, ry: 8 }], pages: [{ page: 1, here: 'weighing-house', who: ['Ines Var'], reveal: [] }, { page: 2, here: 'quay', reveal: ['quay-lane', 'river'] }] }
          : { places: [{ id: 'mill', name: 'The Mill', kind: 'mill', map: 'saltgate', x: 75, y: 30 }], pages: [{ page: 1, here: 'mill', reveal: [] }] };
        return reply(200, { id: 'gen-atlas', model: body.model, choices: [{ message: { content: JSON.stringify(map) } }], usage: { cost: 0.001 } });
      }
      if (/You keep the continuity notes of a serial novel/.test(body.messages[0].content)) return reply(200, { id: 'gen-nkeep', model: body.model, choices: [{ message: { content: JSON.stringify({ chapters: [{ n: 1, title: 'The Scale', summary: 'Ines weighs saffron.' }], people: [{ name: 'Ines Var', known: 'apothecary' }], places: [], open: ['who cheats?'], when: 'dusk, day 1' }) } }], usage: { cost: 0.002 } });
      if (/You write the index at the back of an illustrated novel/.test(body.messages[0].content)) {
        const entries = /KNOWN: saffron/.test(body.messages[1].content) ? [{ term: 'saffron', also: [], what: 'Again.', how: '', page: 1, picture: null }] : [{ term: 'saffron', also: ['grains'], what: 'The dried stigmas of the saffron crocus.', how: 'Sold by weight; a gram takes about 150 flowers.', page: 1, picture: 1, look: 'red threads on the scale pan' }, { term: 'phlogiston', also: [], what: 'Not on the pages.', how: '', page: 2, picture: null }];
        return reply(200, { id: 'gen-nindex', model: body.model, choices: [{ message: { content: JSON.stringify({ entries }) } }], usage: { cost: 0.001 } });
      }
      if (/This sheet holds four illustrations/.test(body.messages[0].content)) {
        const pictures = [{ effect: 'fog', at: null, wind: 'left', color: null, water: [0.05, 0.3, 0.35, 0.49], energy: 'calm', ...(/"marks"/.test(body.messages[0].content) ? { marks: [{ term: 'saffron', box: [0.1, 0.1, 0.2, 0.2] }, { term: 'unknown', box: [0.1, 0.1, 0.2, 0.2] }] } : {}) }, { effect: 'rain', at: null, wind: null, color: null, water: null, energy: 'tense', faces: [{ name: 'Ines Var', box: [0.55, 0.04, 0.65, 0.2] }, { name: 'the merchant', box: [0.85, 0.05, 0.94, 0.21] }] }, { effect: 'none', water: null, energy: 'calm' }, { effect: 'embers', at: [0.6, 0.85], color: '#ff9040', water: null, energy: 'calm' }];
        return reply(200, { id: 'gen-sheetlook', model: body.model, choices: [{ message: { content: JSON.stringify({ pictures, ...(/"people" \(at the top level/.test(body.messages[0].content) ? { people: [{ name: 'Merchant', look: 'A gaunt man with a red beard in a mustard-yellow coat, as painted.', box: [0.75, 0.05, 0.95, 0.45] }] } : {}) }) } }], usage: { cost: 0.003 } });
      }
      if (/You turn a chapter of a serial novel into the pages of an illustrated book/.test(body.messages[0].content)) {
        const adapted = {
          pages: [{ text: 'Ines weighed the saffron twice and did not like the answer. '.repeat(6), lines: [{ speaker: 'Ines Var', text: 'Light by three grains.' }], picture: 'The barge at dawn, Ines Var at her scale under an oilcloth awning.', shape: 'wide' }, { text: 'The merchant walked off along the pier.', lines: [], picture: '' }, { text: 'Rain came.', lines: [{ speaker: 'Ines Var', text: 'You cheated me.', side: 'left' }, { speaker: 'Merchant', text: 'Prove it.', side: 'right' }, { speaker: 'Ines Var', text: 'I will.', side: 'left' }], picture: 'Ines and the merchant face each other under the awning, rain.', talk: true, after: 'He walked off without the saffron.' }, { text: 'She did not like the answer.', lines: [], picture: 'A third picture that is over budget.' }],
          questions: [1, 2, 3].map(q => ({ about: `Question ${q}?`, options: [1, 2, 3].map(o => ({ label: `Answer ${q}.${o}` })) })),
          kind: 'a day at work', when: 'dusk, day 1', weather: 'rain', facts: ['The merchant cheats.'], consequences: [],
          people: [{ name: 'Merchant', look: 'A stout man of fifty, bald, in a mustard-yellow coat.' }],
        };
        return reply(200, { id: 'gen-nadapt', model: body.model, choices: [{ message: { content: JSON.stringify(adapted) } }], usage: { cost: 0.005 } });
      }
      if (/You are the world-builder/.test(body.messages[0].content)) {
        const bible = {
          title: 'The Brass Meridian', tagline: 'A thief and a clockwork heron chase a stolen hour across a city of steam.',
          objective: 'Steal back the Meridian Clock before the Guild winds the city to a stop.', stakes: 'The city freezes at midnight, for good.',
          look: 'Ink and watercolour, brass and soot palette, gaslight.',
          world: ['Orrery City rises in tiers of iron and glass under a permanent haze.', 'The Chronometers Guild sells time by the hour.', 'The undercity floods at every bell.'],
          rules: ['Steam and clockwork only; no electricity.', 'Falls and burns are real.', 'Magic is rare and always costs the user a memory.', 'Nobody can stop the bells.'],
          cast: [
            { name: 'Ines Varga', role: 'lead', look: 'wiry woman in her thirties, olive skin, cropped silver hair, long plum coat, one brass glove', nature: 'A thief with a conscience who wants one last job.', sheet: { kind: 'Woman', age: 34, abilities: { strength: 9, agility: 16, endurance: 11, wits: 14, charm: 12, nerve: 25 }, skills: [{ name: 'Lockpicking', level: 'Expert' }, 'Climbing'], weaknesses: ['Cannot swim'], gear: ['one brass glove'] } },
            { name: 'Pilot', role: 'companion', look: 'a clockwork heron of tarnished copper, as tall as a child, with one glass eye that glows amber', nature: 'Loyal, literal, afraid of rain.' },
          ],
          opposition: 'The Chronometers Guild and its Warden.', concept: 'A city where a guild sells the hours of the day. A thief and her clockwork heron set out to steal them back.', backstory: 'The Guild has sold the city its hours for a century. Ines stole one back.', opening: 'Ines hangs from the Guild tower as the noon bell starts. Pilot has the wrong key.',
        };
        return reply(200, { id: 'gen-bible', model: body.model, choices: [{ message: { content: JSON.stringify(bible) } }], usage: { prompt_tokens: 900, completion_tokens: 600, total_tokens: 1500, cost: 0.02 } });
      }
      if (body.modalities?.includes('audio')) {
        // A music call: an event stream with a small WAV in two base64 pieces.
        const wav = Buffer.alloc(2044); wav.write('RIFF', 0, 'latin1'); wav.writeUInt32LE(2036, 4); wav.write('WAVEfmt ', 8, 'latin1');
        const lines = [wav.subarray(0, 900), wav.subarray(900)].map(part => `data: ${JSON.stringify({ id: 'gen-music', model: body.model, choices: [{ delta: { audio: { data: part.toString('base64') } } }] })}`);
        lines.push(`data: ${JSON.stringify({ id: 'gen-music', model: body.model, choices: [], usage: { prompt_tokens: 100, completion_tokens: 0, total_tokens: 100, cost: 0.04 } })}`, 'data: [DONE]');
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        return res.end(lines.join('\n\n') + '\n\n');
      }
      if (/You write the options readers vote on/.test(body.messages[0].content)) {
        const four = word => [1, 2, 3, 4].map(i => ({ label: `${word} ${i}`, detail: `What ${word} ${i} means for the story.` }));
        const questions = { era: four('Age'), place: four('Place'), physics: four('Physics'), magic: four('Magic'), tone: four('Tone'), lead: four('Lead'), objective: four('Goal'), against: [{ label: 'x' }] };
        return reply(200, { id: 'gen-founding', model: body.model, choices: [{ message: { content: JSON.stringify({ questions }) } }], usage: { prompt_tokens: 400, completion_tokens: 500, total_tokens: 900, cost: 0.012 } });
      }
      if (/You are casting a comic/.test(body.messages[0].content)) {
        const sheet = (kind, strength) => ({ kind, age: 41, abilities: { strength, agility: 9, endurance: 13, wits: 12, charm: 15, nerve: 10 }, skills: [{ name: 'Clockmaking', level: 'master' }], weaknesses: ['Short-sighted'], gear: ['a loupe'] });
        const alt = (name, kind, strength) => ({ name, sheet: sheet(kind, strength), look: `A ${kind} of forty-one, broad, dark skin, grey braids, a green canvas apron and a brass loupe.`, nature: 'A patient maker who wants the hours back.' });
        const parts = [{ for: 'Ines Varga', alternatives: [alt('Tobias Okoro', 'man', 14), alt('Hedda Lund', 'woman', 6)] }, { for: 'Pilot', alternatives: [alt('Cog', 'brass terrier', 8), alt('Ines Again', 'woman', 8)] }];
        return reply(200, { id: 'gen-casting', model: body.model, choices: [{ message: { content: JSON.stringify({ parts }) } }], usage: { prompt_tokens: 900, completion_tokens: 700, total_tokens: 1600, cost: 0.015 } });
      }
      if (/after a change of cast/.test(body.messages[0].content)) {
        const fields = JSON.parse(body.messages[1].content.split('THE TEXTS:\n')[1]);
        const out = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, String(value).replaceAll('Ines', 'Tobias')]));
        return reply(200, { id: 'gen-recast', model: body.model, choices: [{ message: { content: JSON.stringify(out) } }], usage: { prompt_tokens: 500, completion_tokens: 300, total_tokens: 800, cost: 0.006 } });
      }
      if (/You write character sheets/.test(body.messages[0].content)) {
        const sheet = (kind, strength) => ({ kind, age: 30, abilities: { strength, agility: 12, endurance: 11, wits: 14, charm: 9, nerve: 8 }, skills: [{ name: 'Rowing', level: 'expert' }, 'Knots'], weaknesses: ['Afraid of deep water'], gear: ['a lantern'] });
        const cast = { cast: [{ name: 'Ines Varga', sheet: sheet('woman', 15), look: 'A woman of thirty, wiry, cropped silver hair, long plum coat and one brass glove.' }, { name: 'Pilot', sheet: sheet('clockwork heron', 7) }] };
        return reply(200, { id: 'gen-cast', model: body.model, choices: [{ message: { content: JSON.stringify(cast) } }], usage: { prompt_tokens: 500, completion_tokens: 300, total_tokens: 800, cost: 0.004 } });
      }
      if (/You are the stager of an illustrated book/.test(body.messages[0].content)) {
        const stage = { camera: { area: 'water', spot: 'w', facing: 'e' }, who: [{ name: 'Ines Var', area: 'water', spot: 'centre', facing: 'w' }, { name: 'Merchant', area: 'water', spot: 'e', facing: 'w' }] };
        const staged = { pages: [{ page: 1, picture: '', stage, size: 'wide' }, { page: 3, picture: '', stage, size: 'medium' }], changes: [{ area: 'water', spot: 'ne', what: 'spilled saffron on the planks' }] };
        return reply(200, { id: 'gen-stage', model: body.model, choices: [{ message: { content: JSON.stringify(staged) } }], usage: { cost: 0.003 } });
      }
      if (/You are the level designer/.test(body.messages[0].content)) {
        const designs = calls.filter(c => /You are the level designer/.test(c.body.messages?.[0]?.content || '')).length;
        const user = body.messages[1].content;
        // With badPlan, the first plan ever asked for has two rooms on top of each other; the engine sends it back once.
        const overlap = badPlan && designs === 1;
        const level = {
          name: 'The drowned bell tower', summary: 'Open water around a drowned bell tower with one door at the waterline.', cell: 3,
          areas: [
            { id: 'water', name: 'the open water', kind: 'outside', x: 0, y: 0, w: 8, h: 8, view: 'east', look: 'Black water under a grey sky, roofs breaking the surface.' },
            { id: 'tower', name: 'the bell tower', kind: 'room', x: overlap ? 6 : 8, y: 2, w: 4, h: 4, look: 'A round stone room, green with weed, a bell rope hanging.' },
          ],
          exits: [
            { id: 'tower-door', name: 'the tower door', kind: 'door', a: 'water', b: 'tower', look: 'a low arched oak door, half under water' },
            { id: 'tower-slit', name: 'the arrow slit', kind: 'window', a: 'tower', b: 'water' },
            { id: 'channel', name: 'the channel', kind: 'path', a: 'water', b: null, side: 'west', to: 'the harbour' },
          ],
          things: [{ name: 'a Tidewarden cutter', area: 'water', spot: 'ne', note: 'idling, lamps lit' }, { name: 'junk', area: 'nowhere' }],
        };
        const start = [{ name: 'Mara', area: 'water', spot: 'centre' }, { name: 'Odo', area: 'water', spot: 'centre' }];
        const answer = /THE PLAN IN USE:/.test(user) ? { use: 'the-drowned-bell-tower', level: null, start } : { use: '', level, start };
        return reply(200, { id: 'gen-level', model: body.model, choices: [{ message: { content: JSON.stringify(answer) } }], usage: { prompt_tokens: 900, completion_tokens: 300, total_tokens: 1200, cost: 0.004 } });
      }
      if (/You plan one chapter/.test(body.messages[0].content)) {
        const courses = { courses: [{ summary: 'Mara drops the lantern and it sinks; Odo rows for the tower.' }, { summary: 'Mara sets the lantern on the thwart and they sit very still until the shape passes.' }, { summary: 'The lantern explodes for no reason.' }] };
        return reply(200, { id: 'gen-plan', model: body.model, choices: [{ message: { content: JSON.stringify(courses) } }], usage: { prompt_tokens: 700, completion_tokens: 120, total_tokens: 820, cost: 0.003 } });
      }
      if (/judge of realism for a story/.test(body.messages[0].content)) {
        const verdict = { pick: 2, why: 'Sitting still is what frightened people in a small boat do.', fixes: ['Odo keeps his burned hand out of the water.'] };
        return reply(200, { id: 'gen-judge', model: body.model, choices: [{ message: { content: JSON.stringify(verdict) } }], usage: { prompt_tokens: 800, completion_tokens: 40, total_tokens: 840, cost: 0.001 } });
      }
      if (/You are the editor of a comic/.test(body.messages[0].content)) {
        // The lean editor: one caption fixed in panel 3, a must list for every panel (one too long), nothing else.
        const verdict = { panels: [
          { n: 1, problems: [], caption: '', lines: null, picture: '', must: ['Mara and Odo sit in one small skiff beside the bell tower.', 'The lantern glows blue in Mara\'s lap.'] },
          { n: 2, problems: [], must: ['Mara holds the lantern up.'] },
          { n: 3, problems: ['Odo stops rowing for no reason the page gives.'], caption: 'Odo stops rowing to listen for the cutter.', must: ['Odo rests the oars.', 'The cutter is far off.', 'Mara looks back.', 'A fourth item.'] },
        ] };
        return reply(200, { id: 'gen-editor', model: body.model, choices: [{ message: { content: JSON.stringify(verdict) } }], usage: { prompt_tokens: 1500, completion_tokens: 200, total_tokens: 1700, cost: 0.003 } });
      }
      if (/You are the logic editor/.test(body.messages[0].content)) {
        // Finds one action with no reason (panel 3) and rewrites its caption; the other panels hold up.
        const verdict = { panels: [{ n: 1, problems: [] }, { n: 3, problems: ['Odo stops rowing for no reason the page gives.'], caption: 'Odo stops rowing to listen for the cutter.', lines: null, picture: '', must: null }] };
        return reply(200, { id: 'gen-logic', model: body.model, choices: [{ message: { content: JSON.stringify(verdict) } }], usage: { prompt_tokens: 900, completion_tokens: 90, total_tokens: 990, cost: 0.002 } });
      }
      if (/You are the shot checker/.test(body.messages[0].content)) {
        // Finds one line the camera cannot show (panel 2 asks for Odo behind Mara) and rewrites it.
        const verdict = { panels: [{ n: 1, problems: [] }, { n: 2, problems: ['Odo is said to be behind Mara, but both sit on one spot facing the camera.'], picture: '', must: ['Mara holds the lantern at arm\'s length, startled.', 'Odo sits beside her, staring at it.'] }] };
        return reply(200, { id: 'gen-shot', model: body.model, choices: [{ message: { content: JSON.stringify(verdict) } }], usage: { prompt_tokens: 700, completion_tokens: 90, total_tokens: 790, cost: 0.002 } });
      }
      if (/sceptical, practical reader/.test(body.messages[0].content)) {
        const checks = calls.filter(c => /sceptical, practical reader/.test(c.body.messages?.[0]?.content || '')).length;
        const verdict = checks === 1 ? { verdict: 'redo', problems: ['Odo could simply put the lantern down, which costs nothing.'], better: 'Whether to trust the cutter.' } : { verdict: 'ok', problems: [] };
        return reply(200, { id: 'gen-check', model: body.model, choices: [{ message: { content: JSON.stringify(verdict) } }], usage: { prompt_tokens: 600, completion_tokens: 80, total_tokens: 680, cost: 0.002 } });
      }
      const user = body.messages.at(-1).content;
      const n = Number(/Write chapter (\d+) of (\d+)/.exec(user)?.[1] || 1);
      const last = /final chapter/.test(body.messages[0].content);
      const script = {
        title: `Stub chapter ${n}`,
        recap: `Things happened in chapter ${n}.`,
        panels: [
          { shot: { size: 'wide', angle: 'high', light: 'last grey daylight', mood: 'quiet, uneasy', effect: 'Fog' }, picture: 'Wide shot: Mara and Odo in a small skiff at dusk beside a drowned bell tower, the Salt Lantern glowing blue.', caption: `Chapter ${n} opens over the drowned rooftops of Verrow, and the lantern burns cold blue.`, lines: [], must: ['Mara and Odo sit in one small skiff beside the bell tower.', 'The lantern glows blue in Mara\'s lap.'] },
          { shot: { size: 'Medium shot', angle: 'eye', light: 'blue lantern glow from below', mood: 'startled' }, picture: 'Close on Mara holding the glowing lantern at arm\'s length, Odo behind her.', caption: '', lines: [{ speaker: 'Mara', text: 'It lit itself. I did not touch anything!' }, { speaker: 'Odo', text: 'Then put it down. Slowly.' }], must: ['Mara holds the lantern at arm\'s length, startled.'] },
          { shot: { size: 'detail', angle: 'top', light: 'faint blue on black water', mood: 'dread' }, picture: `The dark water beside the skiff, a huge shape turning below the surface.${creature ? ' The pale eel circles the skiff.' : ''}`, caption: 'Out in the dark water, something turns. A Tidewarden cutter idles by the bell tower.', lines: [{ speaker: 'Mara', text: 'Too late for slowly. Tower, bilge, or the cutter?' }], must: ['A huge dark shape turns under the water beside the skiff.'] },
        ],
        ...(creature ? { extras: [{ name: 'the pale eel', look: 'A chalk-white eel as long as two men lying down and as thick as a man\'s thigh.', returns: true }] } : {}),
        tempo: /"tempo": "quiet"\)/.test(user) ? 'quiet' : 'rising',
        consequences: [`Odo's oar hand is burned in chapter ${n}; he rows badly.`],
        dilemma: last ? '' : 'Something huge is rising under the skiff. What do Mara and Odo do with the lantern?',
        options: last ? [] : [
          { label: `Row for the bell tower (${n})`, detail: 'Fast and exposed, but it has a door.' },
          { label: 'Douse the lantern in the bilge', detail: 'It may go dark, or it may not like that.' },
          { label: 'Hail the Tidewarden cutter', detail: 'They will take the lantern, and maybe the skiff.' },
        ],
        facts: [`Fact from chapter ${n}.`],
        state: { when: `dusk, day ${n}`, weather: 'cold drizzle, about 5 degrees', place: 'a skiff by the drowned bell tower', supplies: 'half a loaf, no dry matches', forces: 'the lantern is awake', people: [{ name: 'Mara', condition: 'wet, hungry, steady' }, { name: 'Odo', condition: 'burned hand, frightened' }] },
      };
      // With a floor plan in the brief the narrator stages every panel on it.
      if (/STAGING ON THE FLOOR PLAN/.test(body.messages[0].content)) {
        const boat = facing => [{ name: 'Mara', area: 'water', spot: 'centre', facing, heading: 'tower-door' }, { name: 'Odo', area: 'water', spot: 'centre', facing }];
        script.panels[0].stage = { camera: { area: 'water', spot: 'sw', facing: 'ne' }, who: [...boat('e'), { name: 'the shape below', area: 'water', spot: 'w', facing: 'e' }] };
        script.panels[1].stage = { camera: { area: 'water', spot: 'w', facing: 'east' }, who: boat('w') };
        script.panels[2].stage = { camera: { area: 'water', spot: 'centre', facing: 'w' }, who: [{ name: 'Mara', area: stagingJump ? 'nowhere' : 'water', spot: 'centre', facing: 'w' }] };
        script.changes = [{ area: 'water', spot: 'centre', what: `lamp oil spilled on the water in chapter ${n}` }];
      }
      // The three-question style: the narrator is asked for "questions" instead of a dilemma.
      if (/"questions": \[ exactly 3 questions/.test(body.messages[0].content) && !last) {
        delete script.dilemma; delete script.options;
        script.questions = [
          { about: 'The lantern', options: ['Mara sets the lantern down.', 'Mara throws the lantern overboard.', 'The lantern goes out by itself.'] },
          { about: 'The water', options: ['The shape below swims away.', 'The shape below nudges the skiff.', 'A cutter comes round the bell tower.'] },
          { about: 'Odo', options: ['Odo starts rowing without a word.', 'Odo blames Mara loudly.', 'Odo laughs at the whole thing.'] },
        ];
      }
      return reply(200, { id: 'gen-stub', model: body.model, choices: [{ message: { content: '```json\n' + JSON.stringify(script) + '\n```' } }], usage: { prompt_tokens: 1200, completion_tokens: 400, total_tokens: 1600, cost: 0.01 } });
    }
    if (req.url.endsWith('/images')) {
      const wantsJpeg = body.output_format === 'jpeg';
      return reply(200, { created: 1, data: [{ b64_json: (wantsJpeg ? jpeg(calls.length) : png(calls.length)).toString('base64'), media_type: wantsJpeg ? 'image/jpeg' : 'image/png' }], usage: { cost: 0.04 } });
    }
    return reply(404, { error: { message: 'stub: unknown path' } });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    calls, url: `http://127.0.0.1:${server.address().port}/api/v1`, close: () => server.close(),
  })));
}
