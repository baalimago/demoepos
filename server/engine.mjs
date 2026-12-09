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
import { chatJson, paint } from './openrouter.mjs';
import {
  castVote, claim, loadChapter, loadStory, readJson, readVote, saveChapter, saveStory, storyDir, tally, writeBytes, writeJson,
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
    review: false, direction: '', nextNote: '',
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

function addSpend(amount) {
  if (!amount) return;
  const story = loadStory(STORY_ID);
  story.spend = Math.round((story.spend + amount) * 1e6) / 1e6;
  saveStory(story);
}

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
      const sheet = await paint({ prompt: sheetPrompt(story), aspectRatio: '3:2' });
      fence(owner);
      const file = `sheet.${sheet.ext}`;
      writeBytes(join(storyDir(STORY_ID), 'img', file), sheet.bytes);
      addSpend(sheet.cost);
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
      const written = await writeScript(story, chapter);
      fence(owner);
      chapter.script = written.script;
      chapter.textModel = written.model;
      chapter.usedNote = written.note;
      saveChapter(STORY_ID, chapter);
      addSpend(written.cost);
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

  // 2. Paint. Fallbacks in order: with the model sheet, without it and simpler, then the
  //    previous art with an "art is late" note. A chapter is never skipped for want of a picture.
  if (!chapter.image && !chapter.artLate) {
    story = loadStory(STORY_ID);
    const references = [];
    if (story.sheet) {
      try { references.push({ bytes: readFileSync(join(storyDir(STORY_ID), 'img', story.sheet.file)), mediaType: story.sheet.mediaType }); } catch {}
    }
    const tries = chapter.attempts > MAX_ATTEMPTS ? [] : [
      () => paint({ prompt: scenePrompt(story, chapter.script, references.length > 0), references }),
      () => paint({ prompt: scenePrompt(story, chapter.script, false, true) }),
    ];
    let art = null;
    for (const attempt of tries) {
      try { art = await attempt(); break; } catch (error) { fail('paint', error); }
    }
    fence(owner);
    if (art) {
      const file = `c${String(chapter.n).padStart(4, '0')}-${randomBytes(3).toString('hex')}.${art.ext}`;
      writeBytes(join(storyDir(STORY_ID), 'img', file), art.bytes);
      chapter.image = { file };
      addSpend(art.cost);
      log({ step: 'paint', ok: true, cost: art.cost });
    } else {
      chapter.artLate = true;
      chapter.image = loadChapter(STORY_ID, chapter.n - 1)?.image || null;
    }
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

// Paints the current chapter again without touching its state (admin: "repaint").
async function runRepaint({ owner, log }) {
  const story = loadStory(STORY_ID);
  const chapter = loadChapter(STORY_ID, story.current);
  if (!chapter?.script) return { skipped: true };
  const references = [];
  if (story.sheet) {
    try { references.push({ bytes: readFileSync(join(storyDir(STORY_ID), 'img', story.sheet.file)), mediaType: story.sheet.mediaType }); } catch {}
  }
  const art = await paint({ prompt: scenePrompt(story, chapter.script, references.length > 0), references });
  fence(owner);
  const file = `c${String(chapter.n).padStart(4, '0')}-${randomBytes(3).toString('hex')}.${art.ext}`;
  writeBytes(join(storyDir(STORY_ID), 'img', file), art.bytes);
  const fresh = loadChapter(STORY_ID, chapter.n); // the director may have edited the text meanwhile
  saveChapter(STORY_ID, { ...fresh, image: { file }, artLate: false });
  addSpend(art.cost);
  log({ step: 'repaint', ok: true, cost: art.cost });
  return { chapter: chapter.n, repainted: true };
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

function scenePrompt(story, script, withSheet, simple = false) {
  const inScene = story.cast.filter(c => script.scene.toLowerCase().includes(c.name.split(' ')[0].toLowerCase()));
  return [
    `One wide cinematic comic illustration. Art style: ${story.look}`,
    `Scene: ${script.scene}`,
    ...(simple ? [] : [`Setting: ${story.world[0]}`]),
    ...(inScene.length ? ['Characters:', ...inScene.map(c => `- ${c.name}: ${c.look}`)] : []),
    ...(withSheet ? ['The attached image is the character model sheet. Match faces, hair, clothes and colours to it exactly.'] : []),
    'Compose it so the left half and the right half each work as a picture on their own.',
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
    '  "panels": [ exactly 3 panels: { "caption": "narration box, at most 30 words, or empty string", "lines": [ { "speaker": "name", "text": "at most 22 words" } ] } ],',
    '  "scene": "the single most dramatic moment as one picture for the painter: who is there (at most 3 characters, by name), what they do, where, the light. At most 70 words. No text in the picture.",',
    last
      ? '  "options": [],'
      : '  "options": [ exactly 3 different actions the heroes could take next: { "label": "imperative, at most 8 words", "detail": "one sentence on what it risks or could win" } ],',
    '  "facts": [ up to 3 short new facts that later chapters must respect ]',
    '}',
    'Each panel has a caption, lines, or both; at most 3 lines per panel. Panel 1 goes over the whole picture, panel 2 over its left half, panel 3 over its right half.',
    last ? 'This is the final chapter: bring the story to a satisfying end and leave "options" empty.'
      : 'Make the three options genuinely different (for example bold, careful, strange) and end the chapter on the moment of decision.',
  ].join('\n');
  const user = [
    `STORY: ${story.title}. ${story.tagline}`,
    `WORLD:\n${story.world.map(line => `- ${line}`).join('\n')}`,
    `CAST:\n${castLines(story)}`,
    story.facts.length ? `FACTS SO FAR:\n${story.facts.map(fact => `- ${fact}`).join('\n')}` : '',
    recaps.length ? `STORY SO FAR:\n${recaps.join('\n')}` : '',
    previous ? `PREVIOUS CHAPTER IN FULL:\n${JSON.stringify({ title: previous.script.title, panels: previous.script.panels })}` : '',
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
    title: text(raw?.title, 80), recap: text(raw?.recap, 500), scene: text(raw?.scene, 700),
    panels: [], options: [], facts: [],
  };
  if (!script.title) problems.push('"title" is missing');
  if (!script.recap) problems.push('"recap" is missing');
  if (script.scene.length < 20) problems.push('"scene" is missing or too short');
  const panels = Array.isArray(raw?.panels) ? raw.panels : [];
  if (panels.length < 2 || panels.length > 4) problems.push('"panels" must hold exactly 3 panels');
  for (const panel of panels.slice(0, 3)) {
    const lines = (Array.isArray(panel?.lines) ? panel.lines : [])
      .map(line => ({ speaker: text(line?.speaker, 40), text: text(line?.text, 220) }))
      .filter(line => line.text).slice(0, 3);
    const caption = text(panel?.caption, 320);
    if (!caption && !lines.length) problems.push('a panel has neither caption nor lines');
    script.panels.push({ caption, lines });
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
      n, title: chapter.script.title, panels: chapter.script.panels, image: media(chapter.image), artLate: Boolean(chapter.artLate),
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
    hasSheet: Boolean(story.sheet), spendUsd: story.spend, jobRunning: leaseAlive(),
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
      n, state: chapter.state, script: chapter.script || null, image: media(chapter.image), artLate: Boolean(chapter.artLate),
      chosen: chapter.chosen || null, counts, total: counts.reduce((a, b) => a + b, 0), winner: chapter.result?.winner ?? null,
      closesAt: chapter.closesAt || null, extended: chapter.extended || 0, publishedAt: chapter.publishedAt || null,
      attempts: chapter.attempts || 0, errors: chapter.errors || [], textModel: chapter.textModel || null, directorNote: chapter.directorNote || '',
    });
  }
  return {
    story: {
      id: story.id, title: story.title, status: story.status, error: story.error || story.setupError || null, current: story.current,
      totalChapters: story.totalChapters, pollMinutes: story.pollMinutes, review: Boolean(story.review), direction: story.direction || '',
      nextNote: story.nextNote || '', facts: story.facts, spendUsd: story.spend, sheet: story.sheet ? media(story.sheet) : null, createdAt: story.createdAt,
    },
    chapters, jobRunning: leaseAlive(), models: { text: config.textModel, image: config.imageModel }, time: iso(),
  };
}

export function setDials({ review, direction, nextNote, pollMinutes }) {
  const story = loadStory(STORY_ID);
  if (!story) throw bad('There is no story yet.');
  if (typeof review === 'boolean') story.review = review;
  if (typeof direction === 'string') story.direction = text(direction, 2000);
  if (typeof nextNote === 'string') story.nextNote = text(nextNote, 1000);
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
  saveChapter(STORY_ID, { ...chapter, state: 'generating', script: null, image: null, artLate: false, attempts: 0, errors: [], directorNote: text(note, 1000) });
  return dispatch('chapter', { chapter: chapter.n, by: 'director', rewrite: true }, runChapter);
}

export function repaint() {
  idle();
  const story = loadStory(STORY_ID);
  const chapter = currentOf(story);
  if (!chapter?.script || !['review', 'open'].includes(chapter.state)) throw bad('Only the newest chapter can be repainted.');
  return dispatch('repaint', { chapter: chapter.n }, runRepaint);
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
