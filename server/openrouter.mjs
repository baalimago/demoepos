// OpenRouter calls: chat completions for the narrator, POST /api/v1/images for the painter.
// https://openrouter.ai/docs/guides/overview/multimodal/image-generation
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';
import { pick, roleOfStep, painterAbilities, painterQuality } from './models.mjs';

// Every call, paid or failed, is reported to the meter (the engine's cost ledger) with the
// usage and cost exactly as OpenRouter returned them. A missing cost is recorded as unknown,
// never as zero.
let meter = () => {};
export function setMeter(fn) { meter = fn; }
// The tracer (the engine's pipeline trace) is told what each call was sent and what came back:
// start(info) returns a handle, end(handle, outcome) closes it, mark(handle, patch) adds what
// the code made of the reply. Pictures are named, never passed as bytes.
let tracer = null;
export function setTracer(hooks) { tracer = hooks; }
const traced = (name, ...args) => { try { return tracer?.[name]?.(...args) ?? null; } catch (failure) { console.error('tracer failed', failure); return null; } };
export const markCall = (span, patch) => { if (span) traced('mark', span, patch); };
// The reply as the model sent it: its text, its thinking where the provider shows it, and why it stopped.
function replyOf(json) {
  const choice = json?.choices?.[0];
  if (!choice) return json?.data ? { pictures: json.data.length } : null;
  const answer = choice.message?.content;
  return {
    text: Array.isArray(answer) ? answer.map(part => part.text || '').join('') : answer ?? null,
    ...(choice.message?.reasoning ? { reasoning: choice.message.reasoning } : {}),
    ...(choice.finish_reason ? { finish: choice.finish_reason } : {}),
  };
}

async function post(path, body, timeoutMs, step, tag = null, shown = null) {
  if (!config.openrouterKey) throw new Error('OPENROUTER_API_KEY is not set');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  const span = traced('start', { ...(tag || {}), step, api: path, model: body.model, request: shown });
  const report = (ok, json, error) => {
    const usage = json?.usage || {};
    const cost = Number(usage.cost);
    traced('end', span, { ok, model: json?.model || body.model, costUsd: usage.cost != null && Number.isFinite(cost) ? cost : null, promptTokens: usage.prompt_tokens ?? null, completionTokens: usage.completion_tokens ?? null, ms: Date.now() - started, error: error ? String(error).slice(0, 600) : null, response: replyOf(json) });
    try {
      meter({
        ...(tag || {}), ...(step ? { step } : {}), api: path, ok, model: json?.model || body.model, requestedModel: body.model, generationId: json?.id || null,
        costUsd: usage.cost != null && Number.isFinite(cost) ? cost : null,
        promptTokens: usage.prompt_tokens ?? null, completionTokens: usage.completion_tokens ?? null, totalTokens: usage.total_tokens ?? null,
        ms: Date.now() - started, error: error ? String(error).slice(0, 300) : null,
      });
    } catch (failure) { console.error('cost meter failed', failure); }
  };
  try {
    const response = await fetch(config.openrouterBase + path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.openrouterKey}`,
        'content-type': 'application/json',
        'x-title': 'demoepos',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!response.ok || json?.error) {
      const message = json?.error?.message || text.slice(0, 300) || response.statusText;
      throw Object.assign(new Error(`OpenRouter ${path} ${response.status}: ${message}`), { reported: json });
    }
    if (!json) throw new Error(`OpenRouter ${path}: response was not JSON`);
    report(true, json, null);
    Object.defineProperty(json, 'span', { value: span, enumerable: false });
    return json;
  } catch (error) {
    const message = error?.name === 'AbortError' ? `OpenRouter ${path}: timed out after ${Math.round(timeoutMs / 1000)} s` : error.message;
    report(false, error?.reported || null, message);
    throw new Error(message);
  } finally {
    clearTimeout(timer);
  }
}

// ---- Batch API (Lorentz 2026-12-14: "Batch API yes, we are not very time sensitive") ----------
// https://openrouter.ai/docs/guides/features/batch-api : the same models for about half the price,
// answered within minutes most of the time (Google may take up to 96 hours). Text only: a call
// that carries a picture always goes the normal way. Only work run inside withBatch() (a chapter
// or a story's setup) is batched; the desk's own calls stay quick.
//
// Each batched call is one batch of one request, recorded on the volume under a hash of its body.
// A job that dies while it waits (Edge drops long jobs) is dispatched again, makes the same call
// with the same body and picks the same batch up instead of paying for it twice. A batch that
// fails, expires or is not back within BATCH_WAIT_MINUTES is deleted and the call is sent the
// normal way, so a chapter is never lost to the queue, only delayed.
const batchScope = new AsyncLocalStorage();
export const withBatch = work => (config.batch ? batchScope.run(true, work) : work());
const batching = () => config.batch && batchScope.getStore() === true;
const batchDir = () => join(config.dataDir, 'batches');
const readRecord = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const writeRecord = (file, value) => { try { mkdirSync(batchDir(), { recursive: true }); writeFileSync(file, JSON.stringify(value)); } catch (failure) { console.error('batch record failed', failure); } };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const batchKey = body => createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 40);

async function batchApi(method, path, body = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetch(config.openrouterBase + path, {
      method,
      headers: { authorization: `Bearer ${config.openrouterKey}`, 'x-title': 'demoepos', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!response.ok) throw new Error(`OpenRouter ${method} ${path.replace(/\/batches\/.+/, '/batches/:id')} ${response.status}: ${json?.error?.message || text.slice(0, 200) || response.statusText}`);
    return json || {};
  } finally { clearTimeout(timer); }
}

// Returns the chat completion as post() would, or null when the call should go the normal way.
async function viaBatch(body, step, tag, shown) {
  if (!config.openrouterKey || !batching()) return null;
  // DeepSeek V4.1 Flash 1214's batch never came back (2026-12-15: 30 minutes, then sent normally),
  // and half of a tenth of a cent is not worth the wait.
  if (/^deepseek\//.test(String(body.model || ''))) return null;
  const { models, ...one } = body; // a batch runs one model: the fallbacks are for the normal call
  one.model = String(one.model).replace(/:batch$/, '');
  const file = join(batchDir(), `${batchKey(one)}.json`);
  let record = readRecord(file);
  if (record?.fallback) return null; // an earlier attempt gave up on this batch
  const started = Date.now();
  const span = traced('start', { ...(tag || {}), step, api: '/batches', batch: true, model: one.model, request: { ...shown, settings: { ...(shown?.settings || {}), batch: true } } });
  const report = (ok, json, usage, error) => {
    const cost = Number(usage?.cost);
    const costUsd = usage?.cost != null && Number.isFinite(cost) ? cost : null;
    traced('end', span, { ok, model: json?.model || one.model, costUsd, promptTokens: usage?.prompt_tokens ?? null, completionTokens: usage?.completion_tokens ?? null, ms: Date.now() - started, error: error ? String(error).slice(0, 600) : null, response: replyOf(json) });
    if (record?.metered) return; // paid for and written in the ledger by an earlier attempt
    try {
      meter({
        ...(tag || {}), ...(step ? { step } : {}), api: '/batches', batch: record?.id || true, ok, model: json?.model || one.model, requestedModel: one.model, generationId: json?.id || null,
        costUsd, promptTokens: usage?.prompt_tokens ?? null, completionTokens: usage?.completion_tokens ?? null, totalTokens: usage?.total_tokens ?? null,
        ms: Date.now() - (record?.at || started), error: error ? String(error).slice(0, 300) : null,
      });
    } catch (failure) { console.error('cost meter failed', failure); }
  };
  try {
    if (!record?.id) {
      // endpoint and model must come before requests in the body (OpenRouter's batch quickstart).
      const made = await batchApi('POST', '/batches', { endpoint: '/v1/chat/completions', model: one.model, requests: [{ custom_id: 'r1', body: one }] });
      if (!made.id) throw new Error('OpenRouter /batches: no batch id in the answer');
      record = { id: made.id, at: Date.now(), step, model: one.model };
      writeRecord(file, record);
    }
    const deadline = record.at + config.batchWaitMinutes * 60_000;
    for (;;) {
      let got = null;
      try { got = await batchApi('GET', `/batches/${encodeURIComponent(record.id)}`); } catch (error) { if (/ 4(04|10)\b/.test(error.message)) throw error; } // a network slip: ask again
      if (got?.status === 'completed') {
        const entry = (Array.isArray(got.results) ? got.results : []).find(item => item?.custom_id === 'r1') || got.results?.[0];
        const json = entry?.response?.body;
        if (!json?.choices || (entry.response.status_code && entry.response.status_code !== 200)) throw new Error(`batch answered with an error: ${String(entry?.error?.message || entry?.error || entry?.response?.status_code || 'no result').slice(0, 200)}`);
        const usage = json.usage?.cost != null ? json.usage : got.usage || json.usage || {};
        report(true, json, usage, null);
        if (!record.metered) { record = { ...record, metered: true, doneAt: Date.now() }; writeRecord(file, record); }
        Object.defineProperty(json, 'span', { value: span, enumerable: false });
        Object.defineProperty(json, 'batchFile', { value: file, enumerable: false });
        return json;
      }
      if (['failed', 'expired', 'cancelled'].includes(got?.status)) throw new Error(`batch ${got.status}${got.error?.message ? `: ${got.error.message}` : ''}`);
      if (Date.now() > deadline) throw new Error(`batch not back after ${config.batchWaitMinutes} minutes`);
      await sleep(config.batchPollSeconds * 1000);
    }
  } catch (error) {
    const message = `${String(error.message || error).slice(0, 300)}; sent the normal way instead`;
    report(false, null, null, message);
    if (record?.id && !record.metered) batchApi('DELETE', `/batches/${encodeURIComponent(record.id)}`).catch(() => {});
    writeRecord(file, { ...(record || { at: started, step }), fallback: true, metered: true, error: message });
    return null;
  }
}

// A batched reply the code refused (bad JSON, a page cut with no pages) must not be handed back to
// the next attempt from the record: forgetting it makes the same call ask the model again.
// (0.76.0 lost chapter 2 this way: eight attempts all got the same refused page cut.)
const forgetter = json => () => { if (json?.batchFile) { try { rmSync(json.batchFile, { force: true }); } catch {} } };

// Models sometimes wrap JSON in a code fence or add a sentence around it.
export function parseJsonLoose(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(raw); } catch {}
  const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(raw.slice(start, end + 1));
  throw new Error('model did not return JSON');
}

// DeepSeek V4.1 Flash thinks at length whatever effort it is asked for: live on 2026-12-15 its
// page cut spent all 16,000 tokens thinking and its cut check all 8,000, so both replies were empty
// (the check was skipped). Its tokens cost about a fortieth of Neon's, so it gets three times the room.
export const roomFor = (model, maxTokens) => (/^deepseek\//.test(String(model || '')) ? Math.min(48000, maxTokens * 3) : maxTokens);

// Returns { value, cost, model }. The model comes from the step's job (models.mjs): the story's
// own choice, or the default. image: { bytes, mediaType } makes it a call to the picture checker.
// tag: extra facts for the cost ledger (panel, round).
export async function chatJson({ system, user, maxTokens = 12000, image = null, images = null, temperature = 0.9, reasoning = null, step = null, model = null, tag = null, timeoutMs = 240_000 }) {
  // images: several pictures in one call (the benchmark judge reads a whole chapter at once).
  const pictures = images?.length ? images : image ? [image] : [];
  if (pictures.length) image = pictures[0];
  const role = image ? 'vision' : roleOfStep(step);
  const models = (image ? [model, pick('vision'), pick('text')] : [model, pick(role), pick('text'), ...config.textFallbacks]).filter((model, index, all) => model && all.indexOf(model) === index).slice(0, 3); // OpenRouter refuses more than 3
  const content = image
    ? [{ type: 'text', text: user }, ...pictures.map(one => ({ type: 'image_url', image_url: { url: `data:${one.mediaType};base64,${one.bytes.toString('base64')}` } }))]
    : user;
  const body = {
    model: models[0],
    ...(models.length > 1 ? { models } : {}),
    messages: [{ role: 'system', content: system }, { role: 'user', content }],
    response_format: { type: 'json_object' },
    max_tokens: roomFor(models[0], maxTokens),
    temperature,
    ...(reasoning ? { reasoning: { effort: reasoning } } : {}),
  };
  const shown = {
    system, user, ...(image ? { pictures: pictures.map(one => ({ what: one.what || 'the picture to check', file: one.file || null })) } : {}),
    settings: { model: models[0], ...(models.length > 1 ? { fallbacks: models.slice(1) } : {}), max_tokens: roomFor(models[0], maxTokens), temperature, ...(reasoning ? { reasoning } : {}), response_format: 'json_object' },
  };
  // Pictures cannot go in a batch (base64 is refused there). JSON replies stay out of batches too:
  // live on 2026-12-14 Gemini 4 Neon in a batch flattened nested JSON (the page cut sent pages as
  // bare strings, the editor its notes as JSON-in-strings) where the same call answered normally
  // is fine. BATCH_JSON=on tries it again.
  const json = (!image && config.batchJson && await viaBatch(body, step, { role, ...(tag || {}) }, shown)) || await post('/chat/completions', body, timeoutMs, step, { role, ...(tag || {}) }, shown);
  const answer = json.choices?.[0]?.message?.content;
  const text = Array.isArray(answer) ? answer.map(part => part.text || '').join('') : answer;
  let value;
  try { value = parseJsonLoose(text); } catch (error) { forgetter(json)(); markCall(json.span, { verdict: 'unusable', why: 'The reply was not JSON, so the code could not read it.' }); throw error; }
  return { value, cost: Number(json.usage?.cost) || 0, model: json.model || models[0], span: json.span, forget: forgetter(json) };
}

// Plain text back (prose), for the writers' room (novel.mjs). Returns { text, cost, model }.
export async function chatText({ system, user, maxTokens = 9000, temperature = 0.85, reasoning = null, step = null, model = null, tag = null, timeoutMs = 420_000 }) {
  const role = roleOfStep(step);
  const models = [model, pick(role), pick('text'), ...config.textFallbacks].filter((one, index, all) => one && all.indexOf(one) === index).slice(0, 3);
  const body = {
    model: models[0],
    ...(models.length > 1 ? { models } : {}),
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    max_tokens: roomFor(models[0], maxTokens),
    temperature,
    ...(reasoning ? { reasoning: { effort: reasoning } } : {}),
  };
  const shown = { system, user, settings: { model: models[0], max_tokens: roomFor(models[0], maxTokens), temperature, ...(reasoning ? { reasoning } : {}) } };
  const json = (await viaBatch(body, step, { role, ...(tag || {}) }, shown)) || await post('/chat/completions', body, timeoutMs, step, { role, ...(tag || {}) }, shown);
  const answer = json.choices?.[0]?.message?.content;
  const text = Array.isArray(answer) ? answer.map(part => part.text || '').join('') : answer;
  if (!String(text || '').trim()) { forgetter(json)(); throw new Error('model returned no text'); }
  return { text: String(text), cost: Number(json.usage?.cost) || 0, model: json.model || models[0], span: json.span, forget: forgetter(json) };
}

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

// What a painter's request may carry. `can` is the model's entry in OpenRouter's catalogue
// (models.mjs), or null when the catalogue could not be read: then only OpenAI's image models,
// which these knobs were written for, are sent quality and format.
export function painterKnobs(model, can) {
  const takes = name => (can ? can.params.includes(name) : name !== 'resolution' && model.startsWith('openai/'));
  const quality = painterQuality();
  // JPEG, so the server can crop and resize it; a model without the choice answers in its own format.
  const format = takes('output_format') && (!can?.formats?.length || can.formats.includes(config.imageFormat)) ? config.imageFormat : '';
  return {
    ...(quality && takes('quality') && (!can?.qualities?.length || can.qualities.includes(quality)) ? { quality } : {}),
    ...(config.imageResolution && takes('resolution') ? { resolution: config.imageResolution } : {}),
    ...(format ? { output_format: format } : {}),
    ...(format && format !== 'png' && config.imageCompression && takes('output_compression') ? { output_compression: config.imageCompression } : {}),
  };
}

// references: [{ bytes: Buffer, mediaType }]. Returns { bytes, ext, cost, model }.
export async function paint({ prompt, references = [], aspectRatio = '16:9', step = null, tag = null, model: chosen = '', resolution = '' }) {
  // `model`: a one-off painter for a side-by-side trial; otherwise the story's painter.
  const model = chosen || pick('image');
  const can = await painterAbilities(model);
  const sent = can ? references.slice(0, can.references) : references;
  // `resolution`: a size for this one picture (the novel's grid sheet is painted at 2K and cut in four).
  const knobs = { ...painterKnobs(model, can), ...(resolution && (can ? can.params.includes('resolution') : false) ? { resolution } : {}) };
  const json = await post('/images', {
    model,
    prompt,
    aspect_ratio: aspectRatio,
    ...knobs,
    ...(sent.length ? {
      input_references: sent.map(ref => ({
        type: 'image_url',
        image_url: { url: `data:${ref.mediaType};base64,${ref.bytes.toString('base64')}` },
      })),
    } : {}),
  }, 240_000, step, { role: 'image', ...(tag || {}) }, {
    prompt, pictures: sent.map((ref, index) => ({ what: ref.what || `reference ${index + 1}`, file: ref.file || null })),
    ...(references.length > sent.length ? { left_out: `${references.length - sent.length} reference picture(s): this painter takes at most ${can.references}` } : {}),
    settings: { model, aspect_ratio: aspectRatio, ...knobs },
  });
  const item = json.data?.[0];
  if (!item) throw new Error('OpenRouter /images: no image in the response');
  let bytes, mediaType = item.media_type;
  if (item.b64_json) {
    bytes = Buffer.from(item.b64_json, 'base64');
  } else if (item.url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    try {
      const response = await fetch(item.url, { signal: controller.signal });
      if (!response.ok) throw new Error(`could not download the image: ${response.status}`);
      if (Number(response.headers.get('content-length')) > 25_000_000) throw new Error('the image is too large');
      bytes = Buffer.from(await response.arrayBuffer());
      mediaType = mediaType || response.headers.get('content-type');
    } catch (error) {
      throw new Error(error?.name === 'AbortError' ? 'downloading the image timed out' : String(error.message || error));
    } finally {
      clearTimeout(timer);
    }
  } else {
    throw new Error('OpenRouter /images: neither url nor b64_json in the response');
  }
  if (bytes.length > 25_000_000) throw new Error('OpenRouter /images: image is too large');
  if (bytes.length < 1000) throw new Error('OpenRouter /images: image is suspiciously small');
  return { bytes, ext: EXT[mediaType] || sniff(bytes), mediaType: mediaType || 'image/png', cost: Number(json.usage?.cost) || 0, model: json.model || model, span: json.span };
}

function sniff(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg';
  if (bytes.slice(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return 'png';
}

// Music: an audio-output model through chat completions, which OpenRouter only serves as a
// stream (https://openrouter.ai/docs/guides/overview/multimodal/audio). The base64 pieces in
// choices[0].delta.audio.data are joined into one file. Returns { bytes, ext, mediaType, cost }.
const SOUND = [
  [bytes => bytes.subarray(0, 3).toString('latin1') === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0), 'mp3', 'audio/mpeg'],
  [bytes => bytes.subarray(0, 4).toString('latin1') === 'RIFF', 'wav', 'audio/wav'],
  [bytes => bytes.subarray(0, 4).toString('latin1') === 'OggS', 'ogg', 'audio/ogg'],
  [bytes => bytes.subarray(0, 4).toString('latin1') === 'fLaC', 'flac', 'audio/flac'],
  [bytes => bytes.subarray(4, 8).toString('latin1') === 'ftyp', 'm4a', 'audio/mp4'],
];
export async function compose({ prompt, step = 'music' }) {
  if (!config.openrouterKey) throw new Error('OPENROUTER_API_KEY is not set');
  const path = '/chat/completions';
  const body = { model: pick('music'), modalities: ['text', 'audio'], audio: { format: 'mp3' }, stream: true, usage: { include: true }, messages: [{ role: 'user', content: prompt }] };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300_000);
  const started = Date.now();
  let last = null;
  const span = traced('start', { role: 'music', step, api: path, model: body.model, request: { prompt, settings: { model: body.model, modalities: body.modalities, format: 'mp3' } } });
  const report = (ok, error, bytes = 0) => {
    const usage = last?.usage || {};
    const cost = Number(usage.cost);
    traced('end', span, { ok, model: last?.model || body.model, costUsd: usage.cost != null && Number.isFinite(cost) ? cost : null, promptTokens: usage.prompt_tokens ?? null, completionTokens: usage.completion_tokens ?? null, ms: Date.now() - started, error: error ? String(error).slice(0, 600) : null, response: bytes ? { audio: `${bytes} bytes` } : null });
    try {
      meter({ role: 'music', step, api: path, ok, model: last?.model || body.model, requestedModel: body.model, generationId: last?.id || null,
        costUsd: usage.cost != null && Number.isFinite(cost) ? cost : null,
        promptTokens: usage.prompt_tokens ?? null, completionTokens: usage.completion_tokens ?? null, totalTokens: usage.total_tokens ?? null,
        ms: Date.now() - started, error: error ? String(error).slice(0, 300) : null });
    } catch (failure) { console.error('cost meter failed', failure); }
  };
  try {
    const response = await fetch(config.openrouterBase + path, {
      method: 'POST', headers: { authorization: `Bearer ${config.openrouterKey}`, 'content-type': 'application/json', 'x-title': 'demoepos' },
      body: JSON.stringify(body), signal: controller.signal,
    });
    const raw = await response.text();
    if (!response.ok) {
      let message = raw.slice(0, 300);
      try { message = JSON.parse(raw).error?.message || message; } catch {}
      throw new Error(`OpenRouter music ${response.status}: ${message}`);
    }
    const pieces = [];
    const take = json => {
      if (!json) return;
      if (json.error) throw new Error(`OpenRouter music: ${json.error.message || 'error in the stream'}`);
      if (json.usage || json.id) last = { ...(last || {}), ...json, usage: json.usage || last?.usage };
      for (const choice of json.choices || []) {
        const data = choice.delta?.audio?.data ?? choice.message?.audio?.data;
        if (data) pieces.push(data);
      }
    };
    if (raw.trimStart().startsWith('{')) take(JSON.parse(raw)); // answered whole, not as a stream
    else for (const line of raw.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let json = null;
      try { json = JSON.parse(data); } catch { continue; }
      take(json);
    }
    // Each piece is base64 of its own bytes, so decode one by one.
    const bytes = Buffer.concat(pieces.map(piece => Buffer.from(piece, 'base64')));
    if (bytes.length < 1000) throw new Error('OpenRouter music: no audio in the response');
    const kind = SOUND.find(([test]) => test(bytes));
    if (!kind) throw new Error('OpenRouter music: the audio came in a format a browser cannot play');
    report(true, null, bytes.length);
    const cost = Number(last?.usage?.cost);
    return { bytes, ext: kind[1], mediaType: kind[2], cost: Number.isFinite(cost) ? cost : 0, model: last?.model || body.model, span };
  } catch (error) {
    const message = error?.name === 'AbortError' ? 'OpenRouter music: timed out after 300 s' : error.message;
    report(false, message);
    throw new Error(message);
  } finally {
    clearTimeout(timer);
  }
}
