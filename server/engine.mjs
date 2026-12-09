// The turn engine. A cron tick calls advance(); it never waits for a model. It closes a poll
// that is due, or starts the next step as a background job (jobs.mjs) and returns its id.
//
// One chapter per turn:  generating -> open (poll running) -> closed (tallied, d20 rolled)
// The steps inside "generating" are saved one by one (script, then art), so a job that dies
// with its instance is picked up by a later tick where it stopped. A lease file with a
// heartbeat tells a dead job from a slow one, and every save checks the lease is still ours.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';
import { seed } from './seed.mjs';
import { startJob } from './jobs.mjs';
import { chatJson, paint, setMeter } from './openrouter.mjs';
import { makeVariants } from './images.mjs';
import {
  appendCost, castVote, claim, loadChapter, readCosts, loadStory, readJson, readVote, saveChapter, saveStory, storyDir, tally, writeBytes, writeJson,
} from './store.mjs';

const STORY_ID = seed.id;
const MAX_ATTEMPTS = 3;
const instance = randomBytes(6).toString('hex');
const now = () => Date.now();
const iso = (ms = now()) => new Date(ms).toISOString();

// ---- lease -------------------------------------------------------------------------------

const leaseFile = () => join(storyDir(STORY_ID), 'lease.json');
const readLease = () => readJson(leaseFile());
const leaseAlive = () => { const lease = readLease(); return Boolean(lease?.owner) && now() - lease.at < config.leaseSeconds * 1000; };
const holdLease = (owner, epoch) => writeJson(leaseFile(), { owner, epoch, at: now() });
const dropLease = owner => { const lease = readLease(); if (lease?.owner === owner) writeJson(leaseFile(), { owner: null, epoch: lease.epoch, at: now() }); };
// Taking the lease is an exclusive file create on the next epoch number, so two instances that
// both see a free lease cannot both start the job. Returns the owner id, or null if we lost.
function takeLease() {
  // One read decides both "is it free" and "which epoch is next"; two reads would let a second
  // instance see the first one's fresh lease and claim the epoch after it.
  const lease = readLease();
  if (lease?.owner && now() - lease.at < config.leaseSeconds * 1000) return null;
  const epoch = (lease?.epoch || 0) + 1;
  if (!claim(join(storyDir(STORY_ID), 'claims', `lease-${epoch}`))) return null;
  const owner = `${instance}-${randomBytes(4).toString('hex')}`;
  holdLease(owner, epoch);
  return owner;
}
class LeaseLost extends Error {}
const fence = owner => { if (readLease()?.owner !== owner) throw new LeaseLost('lease lost, another job took over'); };

// ---- seeded dice -------------------------------------------------------------------------

function seeded(story, ...parts) {
  const hash = createHash('sha256').update([story.seed, ...parts].join(':')).digest();
  return hash.readUInt32BE(0);
}

export function outcomeOf(d20) {
  if (d20 === 1) return 'a disaster: it goes badly wrong and something is lost';
  if (d20 <= 7) return 'a failure: it does not work and there is a price';
  if (d20 <= 14) return 'a success at a cost: it works, but with a complication';
  if (d20 <= 19) return 'a clean success';
  return 'a triumph: it works better than anyone hoped';
}

// ---- story -------------------------------------------------------------------------------

function createStory() {
  const story = {
    id: seed.id, title: seed.title, tagline: seed.tagline, look: seed.look, world: seed.world, cast: seed.cast,
    opening: seed.opening, totalChapters: seed.chapters, pollMinutes: config.pollMinutes,
    seed: randomBytes(16).toString('hex'), status: 'setup', current: 0, sheet: null, setupAttempts: 0,
    facts: [], spend: 0, error: null, createdAt: iso(),
    // Director's dials (admin view): hold each chapter for approval, standing direction, a note for the next chapter only.
    review: false, direction: '', nextNote: '', monthlyBudgetUsd: DEFAULT_BUDGET,
  };
  saveStory(story);
  return story;
}

// A job must not undo a pause the director set while it ran: if the story is paused, the new
// status is remembered for the resume instead.
function withStatus(story, status) {
  if (story.status === 'paused') return { ...story, resumeTo: status };
  const { resumeTo, ...rest } = story;
  return { ...rest, status };
}

// ---- cost ledger -------------------------------------------------------------------------
// Every OpenRouter call lands in costs.ndjson with the cost OpenRouter reported for it. The
// ledger is the only source for spend figures; nothing is estimated. `doing` says which step
// of which chapter the next call belongs to (jobs run their calls one after another).
let doing = { chapter: null, step: 'unknown' };
const mark = (chapter, step) => { doing = { chapter, step }; };
setMeter(entry => appendCost({ at: iso(), story: STORY_ID, storyStarted: loadStory(STORY_ID)?.createdAt || null, chapter: doing.chapter, step: doing.step, ...entry }));

export function costSummary(recent = 0) {
  const story = loadStory(STORY_ID);
  const entries = readCosts(STORY_ID);
  const round = value => Math.round(value * 1e6) / 1e6;
  const month = iso().slice(0, 7); // calendar month, UTC
  const sum = { totalUsd: 0, monthUsd: 0, month, storyUsd: 0, calls: entries.length, failedCalls: 0, unreportedCalls: 0, byStep: {}, byModel: {}, byChapter: {} };
  for (const entry of entries) {
    if (!entry.ok) sum.failedCalls += 1;
    // A successful call without a cost from OpenRouter is counted as unknown, and shown as such.
    if (entry.ok && entry.costUsd == null) sum.unreportedCalls += 1;
    const cost = entry.costUsd || 0;
    sum.totalUsd += cost;
    if (String(entry.at).startsWith(month)) sum.monthUsd += cost;
    const kind = { write: 'text', sheet: 'art', paint: 'art', repaint: 'art', look: 'vision' }[entry.step] || 'other';
    sum.byStep[kind] = round((sum.byStep[kind] || 0) + cost);
    sum.byModel[entry.model || 'unknown'] = round((sum.byModel[entry.model || 'unknown'] || 0) + cost);
    // The per-chapter table covers the story that is running now, not archived ones.
    if (entry.storyStarted && story && entry.storyStarted !== story.createdAt) continue;
    sum.storyUsd += cost;
    const key = entry.chapter == null ? 'setup' : String(entry.chapter);
    const row = sum.byChapter[key] || (sum.byChapter[key] = { usd: 0, calls: 0, text: 0, art: 0, vision: 0, other: 0 });
    row.usd = round(row.usd + cost); row.calls += 1; row[kind] = round(row[kind] + cost);
  }
  // Spend from before the ledger existed (the first chapters of the first live story).
  sum.beforeLedgerUsd = story?.spend || 0;
  sum.totalUsd = round(sum.totalUsd + sum.beforeLedgerUsd);
  sum.monthUsd = round(sum.monthUsd + (String(story?.createdAt).startsWith(month) ? sum.beforeLedgerUsd : 0));
  sum.storyUsd = round(sum.storyUsd + sum.beforeLedgerUsd);
  sum.budgetUsd = story?.monthlyBudgetUsd ?? DEFAULT_BUDGET;
  if (recent) sum.recent = entries.slice(-recent).reverse();
  return sum;
}
// Lorentz's target is $30 to $40 a month in total (2026-12-09).
const DEFAULT_BUDGET = 35;

// Called by the tick. Returns the ids of the jobs it started.
export function advance() {
  if (!config.openrouterKey) return [];
  let story = loadStory(STORY_ID);
  if (!story) {
    // Two instances may both see "no story": only the one that wins the claim creates it.
    if (!claim(join(storyDir(STORY_ID), 'claims', 'create'))) return [];
    story = createStory();
  }
  if (story.status === 'paused' || story.status === 'ended') return [];
  if (leaseAlive()) return [];
  const started = id => (id ? [id] : []);
  // The budget is checked before any job starts: once the ledger reaches it, the story pauses.
  const costs = costSummary();
  if (costs.monthUsd >= costs.budgetUsd) {
    saveStory({ ...story, status: 'paused', resumeTo: story.status, error: `This month's budget of $${costs.budgetUsd.toFixed(2)} is used up ($${costs.monthUsd.toFixed(2)} spent in ${costs.month}). Raise it on the director's desk and resume, or resume next month.` });
    return [];
  }
  if (story.status === 'setup') return started(dispatch('setup', {}, runSetup));

  let chapter = loadChapter(STORY_ID, story.current);
  if (!chapter) return [];
  // Recover from a crash between closing a poll and moving on: the next chapter is already queued.
  if (chapter.state === 'closed' && chapter.n < story.totalChapters && loadChapter(STORY_ID, chapter.n + 1)) {
    story = { ...story, current: chapter.n + 1 };
    saveStory(story);
    chapter = loadChapter(STORY_ID, story.current);
  }
  if (chapter.state === 'generating') return started(dispatch('chapter', { chapter: chapter.n }, runChapter));
  if (chapter.state === 'open' && now() >= Date.parse(chapter.closesAt)) {
    const next = closePoll(story, chapter);
    if (next) return started(dispatch('chapter', { chapter: next.n }, runChapter));
  }
  return [];
}

function dispatch(kind, input, work) {
  const owner = takeLease();
  if (!owner) return null; // another instance took it a moment ago
  return startJob(kind, input, async ({ log }) => {
    const timer = setInterval(() => { try { const lease = readLease(); if (lease?.owner === owner) holdLease(owner, lease.epoch); } catch {} }, 10_000);
    try {
      return await work({ owner, log });
    } catch (error) {
      if (error instanceof LeaseLost) return { stopped: error.message };
      throw error;
    } finally {
      clearInterval(timer);
      dropLease(owner);
    }
  });
}

// Tally, break ties with the story seed, roll the d20 and queue the next chapter.
// Safe to run twice: votes are refused after closesAt, so the result is the same.
function closePoll(story, chapter, forced = null) {
  const options = chapter.script.options;
  const counts = tally(STORY_ID, chapter.n, options.length);
  const total = counts.reduce((a, b) => a + b, 0);
  if (total === 0 && !forced) {
    // Nobody voted. Keep the poll open for another round instead of spending on a chapter no one asked for.
    chapter.closesAt = iso(now() + story.pollMinutes * 60_000);
    chapter.extended = (chapter.extended || 0) + 1;
    saveChapter(STORY_ID, chapter);
    return null;
  }
  const best = Math.max(...counts);
  const tied = counts.map((count, index) => (count === best ? index : -1)).filter(index => index >= 0);
  let winner = tied[seeded(story, chapter.n, 'tie') % tied.length];
  // by: who decided. "readers" is the vote; "director" is an admin override and the page says so.
  let by = total === 0 ? 'narrator' : 'readers';
  let action = null;
  if (forced?.custom) { winner = null; by = 'director'; action = { label: forced.custom.label, detail: forced.custom.detail || '' }; }
  else if (Number.isInteger(forced?.option)) { if (forced.option !== winner || total === 0) by = 'director'; winner = forced.option; }
  action = action || { label: options[winner].label, detail: options[winner].detail };
  const d20 = (seeded(story, chapter.n, 'roll') % 20) + 1;
  const next = {
    n: chapter.n + 1, state: 'generating', attempts: 0, errors: [], createdAt: iso(),
    chosen: { ...action, by, votes: winner == null ? 0 : counts[winner], total, d20, outcome: outcomeOf(d20) },
  };
  // Order matters for a crash in between: queue the next chapter, close this one, then move on.
  // advance() finishes the last step if it is missing.
  saveChapter(STORY_ID, next);
  saveChapter(STORY_ID, { ...chapter, state: 'closed', closedAt: iso(), result: { counts, winner, by, tieBroken: by === 'readers' && tied.length > 1 } });
  saveStory({ ...loadStory(STORY_ID), current: next.n });
  tallyCache.delete(chapter.n);
  return next;
}

// ---- jobs --------------------------------------------------------------------------------

async function runSetup({ owner, log }) {
  let story = loadStory(STORY_ID);
  if (story.current >= 1) { // setup already happened; never roll the story back to chapter 1
    saveStory(withStatus(story, 'running'));
    return runChapter({ owner, log });
  }
  story.setupAttempts += 1;
  saveStory(story);
  // The character model sheet: painted once, then passed as a reference to every scene so the
  // cast looks the same in chapter 12 as in chapter 1 (the auto-story trick).
  // Two tries, then the story starts without a sheet rather than not at all.
  for (let round = 0; round < 2 && !story.sheet && story.setupAttempts <= 2; round += 1) {
    try {
      mark(null, 'sheet');
      const sheet = await paint({ prompt: sheetPrompt(story), aspectRatio: '3:2' });
      fence(owner);
      const file = `sheet.${sheet.ext}`;
      writeBytes(join(storyDir(STORY_ID), 'img', file), sheet.bytes);
      story = { ...loadStory(STORY_ID), sheet: { file, mediaType: sheet.mediaType } };
      saveStory(story);
      log({ step: 'sheet', ok: true, cost: sheet.cost });
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      story = { ...loadStory(STORY_ID), setupError: String(error.message || error).slice(0, 400) };
      saveStory(story);
      log({ step: 'sheet', ok: false, error: String(error.message || error) });
    }
  }
  fence(owner);
  if (!loadChapter(STORY_ID, 1)) saveChapter(STORY_ID, { n: 1, state: 'generating', attempts: 0, errors: [], createdAt: iso(), chosen: null });
  saveStory({ ...withStatus(loadStory(STORY_ID), 'running'), current: 1 });
  return runChapter({ owner, log });
}

async function runChapter({ owner, log }) {
  let story = loadStory(STORY_ID);
  let chapter = loadChapter(STORY_ID, story.current);
  if (!chapter || chapter.state !== 'generating') return { skipped: true };
  chapter.attempts += 1;
  saveChapter(STORY_ID, chapter);
  const pauseStory = reason => { const fresh = loadStory(STORY_ID); saveStory({ ...fresh, status: 'paused', resumeTo: fresh.status === 'paused' ? fresh.resumeTo : fresh.status, error: reason }); };
  // Checked before any model call: a job that keeps dying with its instance must not retry (and pay) forever.
  if (!chapter.script && chapter.attempts > MAX_ATTEMPTS) {
    pauseStory(`Chapter ${chapter.n} could not be written in ${MAX_ATTEMPTS} attempts.`);
    return { chapter: chapter.n, paused: true };
  }
  const fail = (step, error) => {
    chapter.errors = [...(chapter.errors || []), { step, at: iso(), error: String(error.message || error).slice(0, 400) }].slice(-10);
    saveChapter(STORY_ID, chapter);
    log({ step, ok: false, error: String(error.message || error) });
  };

  // 1. Write. Code validates the script; one inline retry with the validator's complaint.
  if (!chapter.script) {
    try {
      mark(chapter.n, 'write');
      const written = await writeScript(story, chapter);
      fence(owner);
      chapter.script = written.script;
      chapter.textModel = written.model;
      chapter.usedNote = written.note;
      saveChapter(STORY_ID, chapter);
      log({ step: 'write', ok: true, cost: written.cost, model: written.model });
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      fail('write', error);
      if (chapter.attempts >= MAX_ATTEMPTS) {
        // No usable text after every attempt: pause the story (architecture: "story paused, you get an alert").
        pauseStory(`Chapter ${chapter.n} could not be written: ${String(error.message || error).slice(0, 300)}`);
      }
      throw error;
    }
  }

  // 2. Paint, one picture per panel. Panel 1 (the wide establishing shot) goes first; panels 2
  //    and 3 are then painted side by side with the model sheet and panel 1 as references, so
  //    cast, clothes, place and light stay the same across the page. Each finished picture is
  //    saved at once, so a restarted job only paints what is missing.
  if (!chapter.artDone) {
    story = loadStory(STORY_ID);
    const images = chapter.images || chapter.script.panels.map(() => null);
    const paintPanel = async index => {
      if (images[index] || chapter.attempts > MAX_ATTEMPTS) return;
      const art = await paintOne(story, chapter, index, images[0], fail);
      fence(owner);
      if (!art) return;
      images[index] = saveArt(chapter.n, index, art);
      chapter.images = images;
      saveChapter(STORY_ID, chapter);
      log({ step: 'paint', panel: index + 1, ok: true });
    };
    mark(chapter.n, 'paint');
    await paintPanel(0);
    await Promise.all(images.slice(1).map((_, offset) => paintPanel(offset + 1)));
    fence(owner);
    // Fallbacks: a panel without its own picture borrows panel 1's; a chapter with no picture
    // at all runs over the previous chapter's art and says so. A chapter is never skipped.
    chapter.images = images;
    if (!images.some(Boolean)) {
      chapter.artLate = true;
      const previous = loadChapter(STORY_ID, chapter.n - 1);
      chapter.images = images.map((_, index) => previous?.images?.[index] || previous?.images?.[0] || null);
      chapter.visions = previous?.visions || null;
    }
    chapter.artDone = true;
    saveChapter(STORY_ID, chapter);
  }

  // 2b. Look. A vision model reports where the faces and subjects are in each picture, so the
  //     captions can be kept off them. One try each; without an answer a caption goes below
  //     its panel, covering nothing.
  if (!chapter.visions) {
    mark(chapter.n, 'look');
    chapter.visions = await lookAll(loadStory(STORY_ID), chapter, log);
    fence(owner);
    saveChapter(STORY_ID, chapter);
  }

  // 3. Publish and open the poll, or hold the chapter for the director when approval is on.
  fence(owner);
  story = loadStory(STORY_ID);
  if (story.review) {
    chapter.state = 'review';
    chapter.draftAt = iso();
    saveChapter(STORY_ID, chapter);
    return { chapter: chapter.n, published: false, awaitingReview: true };
  }
  publish(story, chapter);
  return { chapter: chapter.n, published: true, artLate: Boolean(chapter.artLate) };
}

// Opens the poll (the last chapter has none) and records the chapter's facts for later chapters.
function publish(story, chapter) {
  const last = chapter.n >= story.totalChapters;
  chapter.state = last ? 'closed' : 'open';
  chapter.publishedAt = iso();
  if (!last) chapter.closesAt = iso(now() + story.pollMinutes * 60_000);
  saveChapter(STORY_ID, chapter);
  saveStory({
    ...(last ? { ...story, status: 'ended', resumeTo: undefined } : withStatus(story, 'running')),
    nextNote: chapter.usedNote && chapter.usedNote === story.nextNote ? '' : story.nextNote,
    facts: [...story.facts, ...(chapter.script.facts || [])].slice(-40),
  });
}

// Paints every panel of the current chapter again without touching its state (admin: "repaint").
async function runRepaint({ owner, log }) {
  const story = loadStory(STORY_ID);
  const chapter = loadChapter(STORY_ID, story.current);
  if (!chapter?.script) return { skipped: true };
  const images = chapter.script.panels.map(() => null);
  const fail = (step, error) => log({ step, ok: false, error: String(error.message || error) });
  mark(chapter.n, 'repaint');
  const paintPanel = async index => {
    const art = await paintOne(story, chapter, index, images[0], fail);
    if (art) images[index] = saveArt(chapter.n, index, art);
  };
  await paintPanel(0);
  await Promise.all(images.slice(1).map((_, offset) => paintPanel(offset + 1)));
  fence(owner);
  if (!images.some(Boolean)) throw new Error('The painter failed for every panel; the old art is kept.');
  // A panel that failed keeps its old picture.
  const merged = images.map((image, index) => image || chapter.images?.[index] || null);
  mark(chapter.n, 'look');
  const visions = await lookAll(story, { ...chapter, images: merged }, log);
  fence(owner);
  const fresh = loadChapter(STORY_ID, chapter.n); // the director may have edited the text meanwhile
  saveChapter(STORY_ID, { ...fresh, images: merged, visions, artLate: false, artDone: true });
  return { chapter: chapter.n, repainted: images.filter(Boolean).length };
}

const sheetReference = story => {
  if (!story.sheet) return [];
  try { return [{ bytes: readFileSync(join(storyDir(STORY_ID), 'img', story.sheet.file)), mediaType: story.sheet.mediaType }]; } catch { return []; }
};
const MEDIA = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const artReference = image => {
  try { return [{ bytes: readFileSync(join(storyDir(STORY_ID), 'img', image.file)), mediaType: MEDIA[image.file.split('.').pop()] || 'image/png' }]; } catch { return []; }
};
// Saves the painter's original (kept as the reference for later panels) and, when it is a JPEG,
// copies cropped to the panel's shape at the widths the page shows. Returns the image record.
function saveArt(n, index, art) {
  const base = `c${String(n).padStart(4, '0')}-p${index + 1}-${randomBytes(3).toString('hex')}`;
  const dir = join(storyDir(STORY_ID), 'img');
  const file = `${base}.${art.ext}`;
  writeBytes(join(dir, file), art.bytes);
  let variants = [];
  try {
    variants = (makeVariants(art.bytes, index === 0 ? 16 / 9 : 4 / 5) || []).map(variant => {
      const name = `${base}-w${variant.w}.jpg`;
      writeBytes(join(dir, name), variant.bytes);
      return { file: name, w: variant.w, h: variant.h, bytes: variant.bytes.length };
    });
  } catch (error) { console.error('resizing failed, serving the original', error); }
  return { file, bytes: art.bytes.length, variants };
}

// One panel's picture: with references first, then a plainer prompt without them. Null if both fail.
async function paintOne(story, chapter, index, first, fail) {
  const wide = index === 0;
  const sheet = sheetReference(story);
  const scene = index > 0 && first ? artReference(first) : [];
  const picture = chapter.script.panels[index].picture;
  const tries = [
    () => paint({ prompt: panelPrompt(story, picture, { wide, sheet: sheet.length > 0, scene: scene.length > 0 }), references: [...sheet, ...scene], aspectRatio: wide ? '16:9' : '4:5' }),
    () => paint({ prompt: panelPrompt(story, picture, { wide, simple: true }), aspectRatio: wide ? '16:9' : '4:5' }),
  ];
  for (const attempt of tries) {
    try { return await attempt(); } catch (error) { fail('paint', error); }
  }
  return null;
}

// ---- looking at the art and placing the lettering -----------------------------------------

const lookAll = (story, chapter, log) => Promise.all(chapter.script.panels.map((_, index) => look(story, chapter, index, log)));

async function look(story, chapter, index, log) {
  const image = chapter.images?.[index];
  if (!image) return { subjects: [], failed: true };
  try {
    const reply = await chatJson({
      temperature: 0, maxTokens: 2500, reasoning: 'low',
      // A mid-size copy is plenty for finding faces and costs fewer tokens than the original.
      image: artReference(image.variants?.find(variant => variant.w >= 800) || image.variants?.at(-1) || image)[0],
      system: [
        'You locate things in a comic illustration so that lettering can be placed without covering them.',
        'Reply with one JSON object only: { "subjects": [ { "name": "who or what", "kind": "face" | "figure" | "object", "box": [x0, y0, x1, y1] } ] }',
        'Coordinates are fractions of the image from 0 to 1: x0,y0 is the top-left corner of the box, x1,y1 the bottom-right; x runs left to right, y top to bottom.',
        'List every visible face (kind "face", a tight box around the head), every main character\'s whole body (kind "figure") and the few objects the scene is about (kind "object"). At most 10 entries. Do not list sky, water or background.',
      ].join('\n'),
      user: `The characters who may appear: ${story.cast.map(c => `${c.name} (${c.look})`).join('; ')}. Use their names where you recognise them.\nThe picture was described as: ${chapter.script.panels[index].picture}`,
    });
    const subjects = cleanSubjects(reply.value?.subjects);
    log({ step: 'look', panel: index + 1, ok: true, subjects: subjects.length });
    return { subjects, model: reply.model };
  } catch (error) {
    log({ step: 'look', panel: index + 1, ok: false, error: String(error.message || error) });
    return { subjects: [], failed: true, error: String(error.message || error).slice(0, 300) };
  }
}

export function cleanSubjects(raw) {
  const subjects = [];
  for (const item of Array.isArray(raw) ? raw.slice(0, 20) : []) {
    let box = Array.isArray(item?.box) ? item.box.map(Number) : [];
    if (box.length !== 4 || box.some(value => !Number.isFinite(value))) continue;
    if (box.some(value => value > 1.5)) box = box.map(value => value / 1000); // some models answer on a 0..1000 grid
    const [x0, y0, x1, y1] = box.map(value => Math.min(1, Math.max(0, value)));
    if (x1 - x0 < 0.01 || y1 - y0 < 0.01) continue;
    subjects.push({ name: text(item.name, 60), kind: ['face', 'figure', 'object'].includes(item.kind) ? item.kind : 'object', box: [x0, y0, x1, y1] });
  }
  return subjects.slice(0, 12);
}

const WEIGHT = { face: 6, figure: 1, object: 2 };

// Pure code, no model: where each panel's caption goes, from that panel's own picture.
// Returns one { caption } per panel: 'tl' | 'tr' | 'bl' | 'br' (a corner of the picture),
// 'below' (under it), or null when the panel has no caption. Panel 1 is 16:9, the others 4:5.
export function computeLayout(script, visions) {
  return script.panels.map((panel, index) => {
    if (!panel.caption) return { caption: null };
    const subjects = visions?.[index]?.subjects || [];
    if (!subjects.length) return { caption: 'below' }; // never analysed: cover nothing
    // The caption box as a share of the panel: wider and shallower on the wide panel.
    const wide = index === 0;
    const boxW = wide ? 0.5 : 0.8;
    const boxH = Math.min(0.5, (wide ? 0.1 : 0.07) + Math.ceil(panel.caption.length / (wide ? 55 : 34)) * (wide ? 0.055 : 0.04));
    const corners = { tl: [0.02, 0.03], tr: [0.98 - boxW, 0.03], bl: [0.02, 0.97 - boxH], br: [0.98 - boxW, 0.97 - boxH] };
    let best = null;
    for (const [corner, [x, y]] of Object.entries(corners)) {
      let cost = 0, onFace = false;
      for (const subject of subjects) {
        const [x0, y0, x1, y1] = subject.box;
        const overlap = Math.max(0, Math.min(x + boxW, x1) - Math.max(x, x0)) * Math.max(0, Math.min(y + boxH, y1) - Math.max(y, y0));
        if (overlap > 0.002 && subject.kind === 'face') onFace = true;
        cost += overlap * WEIGHT[subject.kind];
      }
      if (!onFace && (!best || cost < best.cost - 1e-9)) best = { corner, cost };
    }
    // No corner is clear of every face, or the best one still buries a lot of the subject: go below.
    return { caption: best && best.cost < boxW * boxH * 0.6 ? best.corner : 'below' };
  });
}

// ---- prompts and validators --------------------------------------------------------------

const castLines = story => story.cast.map(c => `- ${c.name} (${c.role}): ${c.look}. ${c.nature}`).join('\n');

function sheetPrompt(story) {
  return [
    `Character model sheet for a comic. Art style: ${story.look}`,
    'Show each character once, full body, standing side by side on a plain light background, evenly lit, facing the viewer:',
    ...story.cast.map((c, index) => `${index + 1}. ${c.look}`),
    'No text, no labels, no lettering, no speech bubbles, no borders.',
  ].join('\n');
}

function panelPrompt(story, picture, { wide, sheet = false, scene = false, simple = false }) {
  const inScene = story.cast.filter(c => picture.toLowerCase().includes(c.name.split(' ')[0].toLowerCase()));
  return [
    `One comic panel, a single ${wide ? 'wide cinematic establishing' : 'closer, portrait-format'} illustration. Art style: ${story.look}`,
    `It shows: ${picture}`,
    ...(simple ? [] : [`Setting: ${story.world[0]}`]),
    ...(inScene.length ? ['Characters:', ...inScene.map(c => `- ${c.name}: ${c.look}`)] : []),
    ...(sheet ? [`The ${scene ? 'first ' : ''}attached image is the character model sheet. Match faces, hair, clothes and colours to it exactly.`] : []),
    ...(scene ? [`The ${sheet ? 'second' : ''} attached image is the previous panel of the same scene. Keep the same place, time of day, light, clothes and props, but compose a new picture from a different angle or distance; do not copy it.`] : []),
    'Leave some calm space (sky, water, wall or shadow) in one corner for a caption.',
    'A single continuous picture. No text, no lettering, no captions, no speech bubbles, no panel borders, no watermark.',
  ].join('\n');
}

function narratorPrompt(story, chapter) {
  const earlier = [];
  for (let n = 1; n < chapter.n; n += 1) {
    const past = loadChapter(STORY_ID, n);
    if (past?.script) earlier.push(past);
  }
  const recaps = earlier.map(past => `Chapter ${past.n}, "${past.script.title}": ${past.script.recap}`);
  const previous = earlier.at(-1);
  const last = chapter.n >= story.totalChapters;
  const left = story.totalChapters - chapter.n;
  const note = [story.nextNote, chapter.directorNote].filter(Boolean).join('\n');
  const system = [
    'You are the narrator of a community-voted adventure comic. Readers vote on what the heroes do, a d20 decides how well it goes, and you write the next chapter.',
    'Write tight, vivid, concrete comic writing: short captions, dialogue that sounds spoken, a clear turn in every chapter. Keep it suitable for a general audience (adventure peril is fine, nothing graphic).',
    'Stay consistent with the world, the cast and the facts so far. Never contradict an established fact. Honour the voted action and the dice outcome exactly: do not soften a failure or undo a success.',
    'Reply with one JSON object only, no markdown, in this shape:',
    '{',
    '  "title": "chapter title, at most 6 words",',
    '  "recap": "one or two sentences of what happened, for your own memory",',
    '  "panels": [ exactly 3 panels: { "picture": "what the painter paints for this panel: who is in it (at most 3 characters, by name), what they do, where, the light, the camera distance. At most 50 words. No text in the picture.", "caption": "narration box, at most 30 words, or empty string", "lines": [ { "speaker": "name", "text": "at most 22 words" } ] } ],',
    last
      ? '  "options": [],'
      : '  "options": [ exactly 3 different actions the heroes could take next: { "label": "imperative, at most 8 words", "detail": "one sentence on what it risks or could win" } ],',
    '  "facts": [ up to 3 short new facts that later chapters must respect ]',
    '}',
    'Each panel has its own picture, and a caption, lines, or both; at most 3 lines per panel. Panel 1 is a wide establishing shot of the scene. Panels 2 and 3 are closer shots of the next two moments, each centred on whoever speaks or acts in it, and each visibly different from the others.',
    last ? 'This is the final chapter: bring the story to a satisfying end and leave "options" empty.'
      : 'Make the three options genuinely different (for example bold, careful, strange) and end the chapter on the moment of decision.',
  ].join('\n');
  const user = [
    `STORY: ${story.title}. ${story.tagline}`,
    `WORLD:\n${story.world.map(line => `- ${line}`).join('\n')}`,
    `CAST:\n${castLines(story)}`,
    story.facts.length ? `FACTS SO FAR:\n${story.facts.map(fact => `- ${fact}`).join('\n')}` : '',
    recaps.length ? `STORY SO FAR:\n${recaps.join('\n')}` : '',
    previous ? `PREVIOUS CHAPTER IN FULL:\n${JSON.stringify({ title: previous.script.title, panels: previous.script.panels.map(({ caption, lines }) => ({ caption, lines })) })}` : '',
    chapter.chosen
      ? `THE READERS VOTED: "${chapter.chosen.label}" (${chapter.chosen.detail})\nTHE DICE: d20 = ${chapter.chosen.d20}, which means ${chapter.chosen.outcome}.`
      : `OPENING SITUATION: ${story.opening}`,
    story.direction ? `DIRECTOR'S STANDING DIRECTION (follow it, never mention it):\n${story.direction}` : '',
    note ? `DIRECTOR'S NOTE FOR THIS CHAPTER (work it in, never mention it):\n${note}` : '',
    `Write chapter ${chapter.n} of ${story.totalChapters}.${!last && left <= 2 ? ' The end is near: steer toward the finale.' : ''}`,
  ].filter(Boolean).join('\n\n');
  return { system, user, last, note: story.nextNote || '' };
}

const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// Returns a cleaned script or throws with a message the narrator can act on.
export function validateScript(raw, { last = false } = {}) {
  const problems = [];
  const script = {
    title: text(raw?.title, 80), recap: text(raw?.recap, 500),
    panels: [], options: [], facts: [],
  };
  if (!script.title) problems.push('"title" is missing');
  if (!script.recap) problems.push('"recap" is missing');
  const panels = Array.isArray(raw?.panels) ? raw.panels : [];
  if (panels.length !== 3) problems.push('"panels" must hold exactly 3 panels');
  for (const panel of panels.slice(0, 3)) {
    const lines = (Array.isArray(panel?.lines) ? panel.lines : [])
      .map(line => ({ speaker: text(line?.speaker, 40), text: text(line?.text, 220) }))
      .filter(line => line.text).slice(0, 3);
    const caption = text(panel?.caption, 320);
    const picture = text(panel?.picture, 500);
    if (!caption && !lines.length) problems.push('a panel has neither caption nor lines');
    if (picture.length < 15) problems.push('a panel has no "picture" description');
    script.panels.push({ picture, caption, lines });
  }
  if (!last) {
    const options = (Array.isArray(raw?.options) ? raw.options : [])
      .map(option => ({ label: text(option?.label, 90), detail: text(option?.detail, 240) }))
      .filter(option => option.label);
    const distinct = new Set(options.map(option => option.label.toLowerCase()));
    if (options.length < 2 || options.length > 4 || distinct.size !== options.length) problems.push('"options" must hold exactly 3 different actions');
    script.options = options.slice(0, 4);
  }
  script.facts = (Array.isArray(raw?.facts) ? raw.facts : []).map(fact => text(fact, 200)).filter(Boolean).slice(0, 3);
  if (problems.length) throw new Error(`script rejected: ${problems.join('; ')}`);
  return script;
}

async function writeScript(story, chapter) {
  const { system, user, last, note } = narratorPrompt(story, chapter);
  let cost = 0, complaint = '';
  for (let round = 0; round < 2; round += 1) {
    const reply = await chatJson({ system, user: complaint ? `${user}\n\nYour previous reply was rejected: ${complaint}. Send the full corrected JSON.` : user });
    cost += reply.cost;
    try {
      return { script: validateScript(reply.value, { last }), cost, model: reply.model, note };
    } catch (error) {
      complaint = error.message;
    }
  }
  throw new Error(complaint);
}

// ---- reader API --------------------------------------------------------------------------

export function vote(reader, n, option, label) {
  const story = loadStory(STORY_ID);
  const chapter = story && loadChapter(STORY_ID, story.current);
  const refuse = message => Object.assign(new Error(message), { status: 409 });
  if (typeof n !== 'number' || typeof option !== 'number') throw Object.assign(new Error('Send the chapter and option as numbers.'), { status: 400 });
  if (!chapter || chapter.n !== n || chapter.state !== 'open') throw refuse('This poll is closed.');
  if (!Number.isInteger(option) || option < 0 || option >= chapter.script.options.length) throw Object.assign(new Error('Unknown option.'), { status: 400 });
  // The page sends the wording it showed. If the director changed that option meanwhile (or the
  // story restarted), the vote is refused rather than counted for words the reader never saw.
  if (label !== undefined && label !== chapter.script.options[option].label) throw refuse('The options changed. Have another look and vote again.');
  if (now() >= Date.parse(chapter.closesAt)) {
    // Past the deadline with votes in: the tick is about to tally, so no vote may land now.
    // Past it with no votes at all: the poll would only be extended, so extend it here and let this vote in.
    if (tally(STORY_ID, n, chapter.script.options.length).some(count => count > 0)) throw refuse('This poll has just closed.');
    chapter.closesAt = iso(now() + story.pollMinutes * 60_000);
    chapter.extended = (chapter.extended || 0) + 1;
    saveChapter(STORY_ID, chapter);
  }
  castVote(STORY_ID, n, reader, option);
  tallyCache.delete(n);
}

// The reader page asks for the tally on every refresh; counting means reading every vote file.
// Cache it for two seconds per chapter. Closing a poll always counts afresh.
const tallyCache = new Map();
function quickTally(n, size) {
  const hit = tallyCache.get(n);
  if (hit && hit.size === size && now() - hit.at < 2000) return hit.counts;
  const counts = tally(STORY_ID, n, size);
  tallyCache.set(n, { counts, size, at: now() });
  return counts;
}

// What the reader gets per panel: its words, its picture and where the caption sits. The
// painter's description stays behind. (chapter.image is the single-picture format of the first live story.)
// For the page: the largest copy as src, every copy in srcset, and the size for layout.
function imageOf(chapter, index) {
  const image = chapter.images?.[index] || chapter.images?.[0] || chapter.image;
  if (!image) return null;
  const variants = image.variants || [];
  if (!variants.length) return { src: media(image), srcset: null, w: null, h: null };
  const largest = variants.at(-1);
  return { src: media(largest), srcset: variants.map(variant => `${media(variant)} ${variant.w}w`).join(', '), w: largest.w, h: largest.h };
}
const withLayout = chapter => {
  const layout = computeLayout(chapter.script, chapter.visions);
  return chapter.script.panels.map((panel, index) => ({ caption: panel.caption, lines: panel.lines, image: imageOf(chapter, index), place: layout[index].caption }));
};
const media = image => (image ? `/media/${STORY_ID}/${image.file}` : null);

// Everything the reader page needs, with nothing internal in it (no prompts, errors or seed).
export function publicView(reader) {
  const story = loadStory(STORY_ID);
  if (!story) return { story: null, chapters: [], ballot: null, generating: Boolean(config.openrouterKey), time: iso() };
  const chapters = [];
  let ballot = null;
  for (let n = 1; n <= story.current; n += 1) {
    const chapter = loadChapter(STORY_ID, n);
    if (!chapter || chapter.state === 'generating' || chapter.state === 'review') continue;
    chapters.push({
      n, title: chapter.script.title, panels: withLayout(chapter), artLate: Boolean(chapter.artLate),
      publishedAt: chapter.publishedAt,
      chosen: chapter.chosen ? { label: chapter.chosen.label, by: chapter.chosen.by || 'readers', votes: chapter.chosen.votes, total: chapter.chosen.total, d20: chapter.chosen.d20, outcome: chapter.chosen.outcome } : null,
    });
    if (chapter.state === 'open') {
      const counts = quickTally(n, chapter.script.options.length);
      ballot = {
        chapter: n, closesAt: chapter.closesAt, extended: chapter.extended || 0,
        options: chapter.script.options.map((option, index) => ({ label: option.label, detail: option.detail, votes: counts[index] })),
        total: counts.reduce((a, b) => a + b, 0),
        myVote: reader ? readVote(STORY_ID, n, reader) : null,
      };
    }
  }
  const current = loadChapter(STORY_ID, story.current);
  return {
    story: { id: story.id, title: story.title, tagline: story.tagline, status: story.status, totalChapters: story.totalChapters, pollMinutes: story.pollMinutes },
    chapters, ballot,
    generating: story.status === 'setup' || current?.state === 'generating' || current?.state === 'review',
    time: iso(),
  };
}

// For the engine room on the page and /api/status.
export function engineStatus() {
  const story = loadStory(STORY_ID);
  if (!story) return null;
  const current = loadChapter(STORY_ID, story.current);
  return {
    story: story.id, status: story.status, chapter: story.current, totalChapters: story.totalChapters,
    chapterState: current?.state || null, attempts: current?.attempts || story.setupAttempts || 0,
    lastError: story.error || current?.errors?.at(-1)?.error || story.setupError || null,
    hasSheet: Boolean(story.sheet), spendUsd: costSummary().totalUsd, jobRunning: leaseAlive(),
  };
}

// ---- director (admin view) ---------------------------------------------------------------
// Every function here is called only behind the admin session check in server.mjs.

const bad = (message, status = 409) => Object.assign(new Error(message), { status });
const currentOf = story => (story ? loadChapter(STORY_ID, story.current) : null);
function idle() { if (leaseAlive()) throw bad('A generation job is running. Try again when it has finished.'); }

export function directorView() {
  const story = loadStory(STORY_ID);
  if (!story) return { story: null, chapters: [], jobRunning: leaseAlive(), time: iso() };
  const chapters = [];
  for (let n = 1; n <= story.current; n += 1) {
    const chapter = loadChapter(STORY_ID, n);
    if (!chapter) continue;
    const options = chapter.script?.options || [];
    const counts = chapter.result?.counts || (options.length ? tally(STORY_ID, n, options.length) : []);
    chapters.push({
      n, state: chapter.state, script: chapter.script || null, images: (chapter.script?.panels || []).map((_, index) => imageOf(chapter, index)?.src || null),
      imageBytes: (chapter.images || []).map(image => (image ? (image.variants?.length ? image.variants.map(variant => variant.bytes) : [image.bytes || null]) : [])), artLate: Boolean(chapter.artLate),
      chosen: chapter.chosen || null, counts, total: counts.reduce((a, b) => a + b, 0), winner: chapter.result?.winner ?? null,
      closesAt: chapter.closesAt || null, extended: chapter.extended || 0, publishedAt: chapter.publishedAt || null,
      layout: chapter.script ? computeLayout(chapter.script, chapter.visions).map(item => item.caption) : [],
      visionFailed: Boolean(chapter.images?.some(Boolean)) && (!chapter.visions || chapter.visions.some(vision => vision?.failed)),
      attempts: chapter.attempts || 0, errors: chapter.errors || [], textModel: chapter.textModel || null, directorNote: chapter.directorNote || '',
    });
  }
  return {
    story: {
      id: story.id, title: story.title, status: story.status, error: story.error || story.setupError || null, current: story.current,
      totalChapters: story.totalChapters, pollMinutes: story.pollMinutes, review: Boolean(story.review), direction: story.direction || '',
      nextNote: story.nextNote || '', facts: story.facts, spendUsd: costSummary().totalUsd, sheet: story.sheet ? media(story.sheet) : null, createdAt: story.createdAt,
    },
    chapters, costs: costSummary(25), jobRunning: leaseAlive(), models: { text: config.textModel, image: config.imageModel, vision: config.visionModel }, time: iso(),
  };
}

export function setDials({ review, direction, nextNote, pollMinutes, budgetUsd }) {
  const story = loadStory(STORY_ID);
  if (!story) throw bad('There is no story yet.');
  if (typeof review === 'boolean') story.review = review;
  if (typeof direction === 'string') story.direction = text(direction, 2000);
  if (typeof nextNote === 'string') story.nextNote = text(nextNote, 1000);
  if (budgetUsd !== undefined) {
    const budget = Number(budgetUsd);
    if (!(budget >= 0 && budget <= 1000)) throw bad('The monthly budget must be between $0 and $1000.', 400);
    story.monthlyBudgetUsd = budget;
  }
  if (pollMinutes !== undefined) {
    const minutes = Number(pollMinutes);
    if (!(minutes >= 1 && minutes <= 10080)) throw bad('Poll length must be between 1 minute and 7 days.', 400);
    story.pollMinutes = minutes; // applies from the next poll that opens
  }
  saveStory(story);
  // Turning approval off releases a draft that was waiting, or it would wait forever.
  const chapter = currentOf(story);
  if (!story.review && chapter?.state === 'review' && !leaseAlive()) publish(loadStory(STORY_ID), chapter);
}

// Manual generation: close the open poll now and write the next chapter. `choice` is
// { option: index } to pick an option, { custom: { label, detail } } for the director's own
// storyline, or empty to go with the leading vote (the narrator's pick when nobody voted).
export function generateNow(choice = {}) {
  idle();
  const story = loadStory(STORY_ID);
  const chapter = currentOf(story);
  if (!story || story.status !== 'running' || chapter?.state !== 'open') throw bad('There is no open poll to close right now.');
  let forced = { leading: true };
  if (choice.custom) {
    const label = text(choice.custom.label, 90);
    if (!label) throw bad('Write the action the heroes take.', 400);
    forced = { custom: { label, detail: text(choice.custom.detail, 240) } };
  } else if (choice.option !== undefined) {
    const option = choice.option;
    if (typeof option !== 'number' || !Number.isInteger(option) || option < 0 || option >= chapter.script.options.length) throw bad('Unknown option.', 400);
    forced = { option };
  }
  const next = closePoll(story, chapter, forced);
  if (typeof choice.note === 'string' && choice.note.trim()) saveChapter(STORY_ID, { ...next, directorNote: text(choice.note, 1000) });
  return dispatch('chapter', { chapter: next.n, by: 'director' }, runChapter); // null: the next tick starts it
}

function draftOf() {
  const story = loadStory(STORY_ID);
  const chapter = currentOf(story);
  if (chapter?.state !== 'review') throw bad('There is no draft waiting for review.');
  return { story, chapter };
}

export function saveDraft(script) {
  idle();
  const { story, chapter } = draftOf();
  const clean = validateScript({ ...script, recap: script?.recap || chapter.script.recap, facts: script?.facts ?? chapter.script.facts }, { last: chapter.n >= story.totalChapters });
  saveChapter(STORY_ID, { ...chapter, script: clean, editedAt: iso() });
}

export function publishDraft() {
  idle();
  const { story, chapter } = draftOf();
  publish(story, chapter);
}

// Throw the draft's text (and its picture) away and write it again, with an optional note.
export function rewriteDraft(note) {
  idle();
  const { chapter } = draftOf();
  saveChapter(STORY_ID, { ...chapter, state: 'generating', script: null, images: null, visions: null, artDone: false, artLate: false, attempts: 0, errors: [], directorNote: text(note, 1000) });
  return dispatch('chapter', { chapter: chapter.n, by: 'director', rewrite: true }, runChapter);
}

export function repaint() {
  idle();
  const story = loadStory(STORY_ID);
  const chapter = currentOf(story);
  if (!chapter?.script || !['review', 'open'].includes(chapter.state)) throw bad('Only the newest chapter can be repainted.');
  return dispatch('repaint', { chapter: chapter.n }, runRepaint);
}

// Look at the art again for every chapter whose picture was never analysed (or failed), so
// their captions can move off the faces. No repainting.
export function relayout() {
  idle();
  return dispatch('relayout', {}, async ({ owner, log }) => {
    const story = loadStory(STORY_ID);
    let done = 0;
    for (let n = 1; n <= story.current; n += 1) {
      const chapter = loadChapter(STORY_ID, n);
      if (!chapter?.script || !chapter.images?.some(Boolean) || (chapter.visions && !chapter.visions.some(vision => vision?.failed))) continue;
      mark(n, 'look');
      const visions = await lookAll(story, chapter, log);
      fence(owner);
      saveChapter(STORY_ID, { ...loadChapter(STORY_ID, n), visions });
      done += 1;
    }
    return { analysed: done };
  });
}

// Ballot edits on the open poll. An option that already has votes keeps its wording: changing
// what people voted for after the fact would falsify the vote.
export function editOption(index, { label, detail }) {
  const story = loadStory(STORY_ID);
  const chapter = currentOf(story);
  if (chapter?.state !== 'open') throw bad('There is no open poll.');
  const options = chapter.script.options;
  const clean = { label: text(label, 90), detail: text(detail, 240) };
  if (!clean.label) throw bad('An option needs a label.', 400);
  if (typeof index !== 'number') throw bad('Unknown option.', 400);
  if (index === options.length) {
    if (options.length >= 4) throw bad('A poll holds at most 4 options.');
    options.push(clean);
  } else {
    if (!Number.isInteger(index) || index < 0 || index >= options.length) throw bad('Unknown option.', 400);
    if (tally(STORY_ID, chapter.n, options.length)[index] > 0) throw bad('That option already has votes, so its wording is locked.');
    options[index] = clean;
  }
  saveChapter(STORY_ID, chapter);
  tallyCache.delete(chapter.n);
}

export function setPaused(paused) {
  const story = loadStory(STORY_ID);
  if (!story) throw bad('There is no story yet.');
  if (story.status === 'ended') throw bad('The story has ended.');
  if (paused) { saveStory({ ...story, resumeTo: story.status === 'paused' ? story.resumeTo : story.status, status: 'paused', error: null }); return; }
  if (story.status !== 'paused') return;
  const chapter = currentOf(story);
  // A story that paused because a chapter could not be written gets a fresh set of attempts.
  if (chapter?.state === 'generating') saveChapter(STORY_ID, { ...chapter, attempts: 0 });
  // A poll that ran out while paused restarts its clock, so readers get a full round.
  if (chapter?.state === 'open' && now() >= Date.parse(chapter.closesAt)) saveChapter(STORY_ID, { ...chapter, closesAt: iso(now() + story.pollMinutes * 60_000) });
  saveStory({ ...story, status: story.current ? (story.resumeTo === 'ended' ? 'ended' : 'running') : 'setup', resumeTo: undefined, error: null });
}

// Archive the story and start a new one from the seed on the next tick.
export function restartStory() {
  idle();
  if (!loadStory(STORY_ID)) return;
  mkdirSync(join(config.dataDir, 'archive'), { recursive: true });
  renameSync(storyDir(STORY_ID), join(config.dataDir, 'archive', `${STORY_ID}-${iso().replace(/[:.]/g, '-')}`));
}
