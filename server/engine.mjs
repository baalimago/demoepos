// The turn engine. A cron tick calls advance(); it never waits for a model. It closes a poll
// that is due, or starts the next step as a background job (jobs.mjs) and returns its id.
//
// One chapter per turn:  generating -> open (poll running) -> closed (tallied, d20 rolled)
// The steps inside "generating" are saved one by one (script, then art), so a job that dies
// with its instance is picked up by a later tick where it stopped. A lease file with a
// heartbeat tells a dead job from a slow one, and every save checks the lease is still ours.
import { createHash, randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';
import { seed } from './seed.mjs';
import { QUESTIONS, builderPrompt, validateBible, cleanSheet, sheetLine, SHEET_SHAPE, SHEET_RULES, foundingPrompt, freshQuestions, castingPrompt, cleanCasting, recastPrompt } from './genesis.mjs';
import { startJob, getJob } from './jobs.mjs';
import { chatJson, paint, setMeter, compose, setTracer, markCall, withBatch } from './openrouter.mjs';
import * as trace from './trace.mjs';
import { makeCopy, makeVariants, cutGrid, cropBox } from './images.mjs';
import { cleanLevel, cleanStage, cleanChanges, checkStaging, levelBrief, stageBrief, stageLine, designerPrompt, STAGING_RULES, slug, cleanSpot, viewSide, leavingOf, layoutChecks, cameraFacts } from './level.mjs';
import { planPicture, planIndex, planKey, tagsOf } from './plan-image.mjs';
import { GENRES, GENRE_IDS, genreOf, genreBrief, cleanKind } from './genres.mjs';
import { CHEAP_MODEL, LEAN_EDITS, PIPELINES, pipelineOf, coursePrompt, cleanCourse, editorPrompt, applyEdits, editPrompt } from './lean.mjs';
import { plateChecks, plateCheckPrompt, cleanPlateCheck, STUDIO_EDITS, PLATES_KEPT, plateSide, plateKey, plateBase, plateStage, platePrompt, castLock, keeperPrompt, cleanKeeper, studioChecks, chiefPrompt, cleanChief } from './studio.mjs';
import { BENCH_ID, BENCH_VERSION, BENCH_STORY, BENCH_CHAPTERS, benchLevel, benchRaw, judgePrompt, readJudge, benchScore } from './bench.mjs';
import { ROLES, QUALITIES, modelOf, setChooser, catalogue, checkChoices, painterAbilities, cleanId as cleanModelId } from './models.mjs';
import { writeDraft, audienceOf, buildBible, writeChapterProse, keepMemory, adaptChapter, checkCut, tailOf, gridPrompt, NOVEL_LOOK, titleFor, namedIn } from './novel.mjs';
import { cartographerPrompt, mergeAtlas, publicAtlas, atlasBrief } from './atlas.mjs';
import { writeIndex, knownTerms, marksAsk, keyOf as indexKey } from './glossary.mjs';
import { ICONS, ICON_OF, landOf, layoutPicture, mapPrompt, iconSheetPrompt } from './atlas-art.mjs';
import {
  admitVoter, appendCost, appendCostNote, readCostNotes, castVote, claim, loadChapter, readCosts, loadStory, readJson, readVote, saveChapter, saveStory, storyDir, tally, writeBytes, writeJson, clearVotes,
  castSuperVote, removeSuperVote, superTally, votersFor,
} from './store.mjs';

// Which story the engine works on. Always the live one, except inside a benchmark job, which runs
// the same code on its own fixed story in its own folder (server/bench.mjs): AsyncLocalStorage
// scopes that to the job's own calls, so readers and the live story never see it.
const scope = new AsyncLocalStorage();
const SID = () => scope.getStore() || seed.id;
// How many times a chapter's job may be started. Only a job that was LOST (Edge replaced its
// instance, a deploy) is started again; a job that failed on its own stops the story at once
// (Lorentz 2026-12-14: "every failure is just a complete waste of money... it should basically
// fail and stop trying"). A new attempt reuses every step the lost one finished (chapter.partial).
const MAX_ATTEMPTS = 4;
const instance = randomBytes(6).toString('hex');
const now = () => Date.now();
const iso = (ms = now()) => new Date(ms).toISOString();

// ---- lease -------------------------------------------------------------------------------

// One lease for every job, benchmark included: a benchmark never runs beside a live chapter.
const leaseFile = () => join(storyDir(seed.id), 'lease.json');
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
  if (!claim(join(storyDir(seed.id), 'claims', `lease-${epoch}`))) return null;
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

// A story without a set length is open-ended and has no last chapter.
const isLast = (story, n) => Boolean(story.totalChapters) && n >= story.totalChapters;

// ---- story -------------------------------------------------------------------------------

// mode 'seed': the built-in story, straight to chapter 1. mode 'genesis': a founding vote
// first; the story's world, rules, cast and objective are built from what readers choose.
function createStory(mode = 'seed', carry = {}) {
  const dials = {
    // Director's dials (admin view): hold each chapter for approval, standing direction, a note for the next chapter only.
    review: Boolean(carry.review), direction: '', nextNote: '',
    pollMinutes: carry.pollMinutes || config.pollMinutes, totalChapters: null,
    ...(carry.ai ? { ai: carry.ai } : {}), // the director's model choices outlive a restart
  };
  const base = { id: SID(), seed: randomBytes(16).toString('hex'), current: 0, sheet: null, setupAttempts: 0, facts: [], spend: 0, error: null, createdAt: iso() };
  const story = mode === 'genesis'
    ? {
      ...base, ...dials, status: 'genesis', title: 'The next story', tagline: 'It does not exist yet. Vote on what it will be.',
      look: '', world: [], rules: [], cast: [], objective: '', opening: '',
      genesis: { questions: QUESTIONS, openedAt: iso(), closesAt: iso(now() + (carry.genesisMinutes || dials.pollMinutes) * 60_000), minutes: carry.genesisMinutes || dials.pollMinutes, extended: 0, result: null, attempts: 0, fresh: config.freshFounding ? 'wanted' : null },
      heroPicks: config.heroPicks,
    }
    : {
      ...base, ...dials, status: 'setup', title: seed.title, tagline: seed.tagline, look: seed.look, world: seed.world, rules: seed.rules || [], cast: seed.cast,
      objective: seed.objective || '', opening: seed.opening, totalChapters: seed.chapters || null,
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

// ---- the making-of -------------------------------------------------------------------------
// While a job runs it notes which phase it is in, so the reader page can show the chapter
// being made: counting, writing, each panel painted and checked, publishing. The note is a
// small file beside the story (any instance can read it); it is removed when the job ends.
const progressFile = () => join(storyDir(SID()), 'progress.json');
const STEPS = {
  count: 'Count the votes', world: 'Build the world', cast: 'Paint the cast', tally: 'Count the votes, roll the d20',
  write: 'Write the chapter', paint: 'Paint and check the panels', publish: 'Letter and publish',
};
let progress = null;
const saveProgress = () => { try { if (progress) writeJson(progressFile(), { ...progress, updatedAt: iso() }); } catch (error) { console.error('progress note failed', error); } };
function startProgress(what, ids, done = []) {
  progress = { what, startedAt: iso(), panels: null, steps: ids.map(id => ({ id, label: STEPS[id], state: done.includes(id) ? 'done' : 'todo' })) };
  saveProgress();
}
// Moves to a step: everything before it is done, it is being done.
function phase(id, patch = {}) {
  if (!progress) return;
  const at = progress.steps.findIndex(step => step.id === id);
  if (at < 0) return;
  progress.steps = progress.steps.map((step, index) => ({ ...step, state: index < at ? 'done' : index === at ? 'doing' : step.state === 'done' ? 'done' : 'todo' }));
  Object.assign(progress, patch);
  saveProgress();
  trace.emit(jobNow, { t: 'phase', id, label: STEPS[id] });
}
// One panel's state within the paint step: 'waiting' | 'painting' | 'checking' | 'repainting' | 'done'.
function panelStage(index, stage) {
  if (!progress?.panels) return;
  progress.panels = progress.panels.map((old, i) => (i === index ? stage : old));
  saveProgress();
}
function endProgress() {
  progress = null;
  try { rmSync(progressFile(), { force: true }); } catch {}
}

// ---- cost ledger -------------------------------------------------------------------------
// Every OpenRouter call lands in costs.ndjson with the cost OpenRouter reported for it. The
// ledger is the only source for spend figures; nothing is estimated. `doing` says which step
// of which chapter the next call belongs to; calls that run side by side (painting and
// checking two panels at once) name their own step.
let doing = { chapter: null, step: 'unknown' };
let jobNow = null; // the background job the next call belongs to, so the cost page can tell runs apart
const mark = (chapter, step) => { doing = { chapter, step }; };
setMeter(entry => appendCost({ at: iso(), story: SID(), storyStarted: loadStory(SID())?.createdAt || null, chapter: doing.chapter, job: jobNow, ...entry, step: entry.step || doing.step }));
// The pipeline trace (trace.mjs): every call of a job with what it was sent and what came back,
// and the notes below for what the code decided by itself. Read on the desk's Pipeline tab.
setTracer({
  start: info => trace.emit(jobNow, { t: 'call', chapter: doing.chapter, ...info, step: info.step || doing.step }),
  end: (seq, outcome) => { if (seq) trace.emit(jobNow, { t: 'done', seq, ...outcome }); },
  mark: (seq, patch) => { if (seq) trace.emit(jobNow, { t: 'mark', seq, ...patch }); },
});
const traceNote = (title, words = '', data = null, step = null) => { trace.emit(jobNow, { t: 'note', chapter: doing.chapter, step: step || doing.step, title, text: words, ...(data ? { data } : {}) }); };
// Which model does which job: the running story's own choices (story.ai), set on the desk.
// A benchmark uses the live story's choices, with the run's own overrides on top (bench story .ai).
setChooser(() => (scope.getStore() ? { ...(loadStory(seed.id)?.ai || {}), ...(loadStory(SID())?.ai || {}) } : loadStory(SID())?.ai));

export function costSummary(recent = 0) {
  const story = loadStory(SID());
  const entries = readCosts(SID());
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
    const kind = { write: 'text', check: 'text', shot: 'text', logic: 'text', plan: 'text', judge: 'text', level: 'text', genesis: 'text', cast: 'text', music: 'music', sheet: 'art', model: 'art', plate: 'art', paint: 'art', repaint: 'art', look: 'vision', keep: 'text' }[entry.step] || 'other';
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
  sum.budgetUsd = null; // no spending limit in the app (Lorentz 2026-12-13: he budgets on OpenRouter)
  if (recent) sum.recent = entries.slice(-recent).reverse();
  return sum;
}

// Called by the tick. Returns the ids of the jobs it started.
export function advance() {
  if (!config.openrouterKey) return [];
  let story = loadStory(SID());
  if (!story) {
    // 2026-12-19: during a deploy the story file read as missing for a moment (another instance
    // was renaming it into place) and this created the seed story over The Cold Tin. A folder
    // that holds a story file or any chapter is never seeded again; the next tick reads it afresh.
    if (existsSync(join(storyDir(SID()), 'story.json')) || existsSync(join(storyDir(SID()), 'chapters'))) return [];
    // Two instances may both see "no story": only the one that wins the claim creates it.
    if (!claim(join(storyDir(SID()), 'claims', 'create'))) return [];
    story = createStory();
  }
  if (leaseAlive()) return [];
  // A benchmark run that lost its job carries on first (it is short, and the director started it).
  if (benchPending()) { const id = resumeBench(); return id ? [id] : []; }
  if (story.status === 'paused' || story.status === 'ended') return [];
  const started = id => (id ? [id] : []);
  // No spending limit here: Lorentz caps the spend on OpenRouter itself (2026-12-13). The ledger still records every call.
  if (story.status === 'genesis') {
    // The options of this founding vote are still to be written; the vote opens when they are.
    if (story.genesis.fresh === 'wanted') return started(dispatch('founding', {}, runFounding));
    if (!story.genesis.result && now() >= Date.parse(story.genesis.closesAt)) story = closeGenesis(story);
    return story.genesis.result ? started(dispatch('genesis', {}, runGenesis)) : [];
  }
  if (story.status === 'pitch') {
    if (!story.pitch.rebuilding && now() >= Date.parse(story.pitch.closesAt)) story = decidePitch(story);
    if (story.status === 'pitch') return story.pitch.rebuilding ? started(dispatch('genesis', { pitch: story.pitch.n + 1 }, runGenesis)) : [];
  }
  if (story.status === 'setup') return started(dispatch('setup', {}, runSetup));

  let chapter = loadChapter(SID(), story.current);
  if (!chapter) return [];
  // Recover from a crash between closing a poll and moving on: the next chapter is already queued.
  if (chapter.state === 'closed' && !isLast(story, chapter.n) && loadChapter(SID(), chapter.n + 1)) {
    story = { ...story, current: chapter.n + 1 };
    saveStory(story);
    chapter = loadChapter(SID(), story.current);
  }
  if (chapter.state === 'generating') return started(dispatch('chapter', { chapter: chapter.n }, runChapter));
  if (chapter.state === 'open' && now() >= Date.parse(chapter.closesAt)) {
    const next = closePoll(story, chapter);
    if (next) return started(dispatch('chapter', { chapter: next.n }, runChapter));
  }
  return [];
}

function dispatch(kind, input, work, storyId = null) {
  const owner = takeLease();
  if (!owner) return null; // another instance took it a moment ago
  // storyId: run the whole job on another story's folder (the benchmark's), lease excepted.
  // A chapter and a story's setup send their text through the Batch API (half price, slower).
  const run = kind === 'chapter' || kind === 'setup' ? ctx => withBatch(() => body(ctx)) : body;
  return startJob(kind, input, ctx => (storyId ? scope.run(storyId, () => run(ctx)) : run(ctx)));
  async function body({ id, log }) {
    jobNow = id;
    const timer = setInterval(() => { try { const lease = readLease(); if (lease?.owner === owner) holdLease(owner, lease.epoch); } catch {} }, 10_000);
    const began = loadStory(SID());
    trace.begin(id, { kind, input, storyStarted: began?.createdAt || null, storyTitle: began?.title || null });
    const close = outcome => trace.end(id, { ...outcome, storyTitle: loadStory(SID())?.title || null });
    try {
      const result = await work({ owner, log });
      close({ status: 'done', result });
      return result;
    } catch (error) {
      if (error instanceof LeaseLost) { close({ status: 'stopped', error: error.message }); return { stopped: error.message }; }
      close({ status: 'error', error: String(error?.message || error).slice(0, 600) });
      throw error;
    } finally {
      clearInterval(timer);
      endProgress();
      dropLease(owner);
      if (jobNow === id) jobNow = null;
    }
  }
}

// Tally, break ties with the story seed, roll the d20 and queue the next chapter.
// Safe to run twice: votes are refused after closesAt, so the result is the same.
function closePoll(story, chapter, forced = null) {
  if (asksOf(chapter)) return closeAsks(story, chapter, forced);
  const options = chapter.script.options;
  const counts = tally(SID(), chapter.n, options.length);
  const total = counts.reduce((a, b) => a + b, 0);
  if (total === 0 && !forced) {
    // Nobody voted. Keep the poll open for another round instead of spending on a chapter no one asked for.
    chapter.closesAt = iso(now() + story.pollMinutes * 60_000);
    chapter.extended = (chapter.extended || 0) + 1;
    saveChapter(SID(), chapter);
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
  saveChapter(SID(), next);
  saveChapter(SID(), { ...chapter, state: 'closed', closedAt: iso(), result: { counts, supers: superTally(SID(), chapter.n, options.length).votes, winner, by, tieBroken: by === 'readers' && tied.length > 1 } });
  saveStory({ ...loadStory(SID()), current: next.n });
  tallyCache.delete(chapter.n);
  return next;
}

// The same for a chapter with three questions: every question has its own winner, and all the
// winners together are what happens next. A question nobody answered is settled by chance.
function closeAsks(story, chapter, forced = null) {
  const asks = chapter.script.questions;
  const counts = asks.map((ask, index) => tally(SID(), askKey(chapter.n, index), ask.options.length));
  const totals = counts.map(row => row.reduce((a, b) => a + b, 0));
  const total = Math.max(...totals);
  if (total === 0 && !forced) {
    chapter.closesAt = iso(now() + story.pollMinutes * 60_000);
    chapter.extended = (chapter.extended || 0) + 1;
    saveChapter(SID(), chapter);
    return null;
  }
  let by = total === 0 ? 'narrator' : 'readers', tieBroken = false, winners, chosen;
  const d20 = (seeded(story, chapter.n, 'roll') % 20) + 1;
  if (forced?.custom) {
    by = 'director';
    winners = asks.map(() => null);
    chosen = { label: forced.custom.label, detail: forced.custom.detail || '', by, votes: 0, total, d20, outcome: outcomeOf(d20) };
  } else {
    winners = asks.map((ask, index) => {
      const row = counts[index], best = Math.max(...row);
      const tied = row.map((count, option) => (count === best ? option : -1)).filter(option => option >= 0);
      let winner = tied[seeded(story, chapter.n, 'tie', index) % tied.length];
      if (tied.length > 1 && totals[index] > 0) tieBroken = true;
      const pick = forced?.picks?.[index];
      if (Number.isInteger(pick) && pick >= 0 && pick < ask.options.length) { if (pick !== winner || totals[index] === 0) by = 'director'; winner = pick; }
      return winner;
    });
    const picks = asks.map((ask, index) => ({ about: ask.about, label: ask.options[winners[index]].label, votes: counts[index][winners[index]], total: totals[index] }));
    chosen = { label: picks.map(pick => pick.label).join(' '), detail: '', picks, by, votes: null, total, d20, outcome: fortuneOf(d20) };
  }
  saveChapter(SID(), { n: chapter.n + 1, state: 'generating', attempts: 0, errors: [], createdAt: iso(), chosen });
  saveChapter(SID(), { ...chapter, state: 'closed', closedAt: iso(), result: { counts, supers: asks.map((ask, index) => superTally(SID(), askKey(chapter.n, index), ask.options.length).votes), winners, winner: null, by, tieBroken: by === 'readers' && tieBroken } });
  saveStory({ ...loadStory(SID()), current: chapter.n + 1 });
  asks.forEach((_, index) => tallyCache.delete(askKey(chapter.n, index)));
  return loadChapter(SID(), chapter.n + 1);
}

// ---- jobs --------------------------------------------------------------------------------

// ---- the founding vote -----------------------------------------------------------------------

const genesisKey = id => `genesis-${id}`;

// Counts every question. With no votes at all the vote stays open for another round (unless
// the director closes it). A question nobody answered, and any tie, is settled by the story's seed.
function closeGenesis(story, forced = false) {
  const { questions } = story.genesis;
  const counts = questions.map(question => tally(SID(), genesisKey(question.id), question.options.length));
  const voters = Math.max(...counts.map(row => row.reduce((a, b) => a + b, 0)));
  if (!voters && !forced) {
    story = { ...story, genesis: { ...story.genesis, closesAt: iso(now() + story.genesis.minutes * 60_000), extended: story.genesis.extended + 1 } };
    saveStory(story);
    return story;
  }
  const result = questions.map((question, index) => {
    // An option the director removed cannot win; votes it got are still shown.
    const live = option => !question.options[option].removed;
    const row = counts[index], best = Math.max(...row.filter((_, option) => live(option))), total = row.reduce((a, b) => a + b, 0);
    const tied = row.map((count, option) => (count === best && live(option) ? option : -1)).filter(option => option >= 0);
    // Nobody answered: the question's own default if it has one (the opening does), else chance.
    if (!total && Number.isInteger(question.fallback)) return { id: question.id, winner: question.fallback, counts: row, total, by: 'default', tieBroken: false };
    return { id: question.id, winner: tied[seeded(story, 'genesis', question.id) % tied.length], counts: row, total, by: total ? 'readers' : 'chance', tieBroken: total > 0 && tied.length > 1 };
  });
  story = { ...loadStory(SID()), genesis: { ...story.genesis, result, closedAt: iso(), closedBy: forced ? 'director' : 'clock' } };
  saveStory(story);
  genesisCache.at = 0;
  return story;
}

// Writes this founding vote's own options (one text call), then starts its clock. If that fails
// twice the vote opens with the built-in options, so a story can always be founded.
async function runFounding({ owner, log }) {
  let story = loadStory(SID());
  if (story?.status !== 'genesis' || story.genesis.fresh !== 'wanted') return { skipped: true };
  const tries = (story.genesis.freshTries || 0) + 1;
  saveStory({ ...story, genesis: { ...story.genesis, freshTries: tries } });
  const open = (questions, fresh, error = null) => {
    const now_ = loadStory(SID());
    saveStory({ ...now_, genesis: { ...now_.genesis, questions, fresh, freshError: error, openedAt: iso(), closesAt: iso(now() + now_.genesis.minutes * 60_000) } });
    genesisCache.at = 0;
  };
  try {
    const earlier = listArchive().slice(0, 3).map(item => (loadStory(item.id)?.premise || []).filter(choice => !['The art', 'A character', 'The opening', 'The company'].includes(choice.title)).map(choice => choice.label).join(', ')).filter(Boolean);
    const { system, user } = foundingPrompt(earlier);
    mark(null, 'genesis');
    const reply = await chatJson({ step: 'genesis', system, user, maxTokens: 8000, temperature: 1, reasoning: 'low' });
    fence(owner);
    const made = freshQuestions(reply.value);
    markCall(reply.span, made.fresh < 4 ? { verdict: 'rejected', why: 'Too few usable options came back.' } : { verdict: 'accepted', why: `${made.fresh} questions got options of their own; the founding vote opens with them.` });
    if (made.fresh < 4) throw new Error('too few usable options came back');
    open(made.questions, 'done');
    log({ step: 'founding', ok: true, fresh: made.fresh });
    return { fresh: made.fresh };
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    log({ step: 'founding', ok: false, error: String(error.message || error) });
    if (tries >= 2) { open(QUESTIONS, 'failed', String(error.message || error).slice(0, 200)); return { fresh: 0 }; }
    throw error;
  }
}

// ---- casting ---------------------------------------------------------------------------------
// With hero picks on, a pitch offers three people for every part: the world-builder's own and
// two alternatives, each with a sheet and a look, painted side by side. Readers pick one per
// part while they vote on the pitch; the winners become the cast when the pitch is accepted.
const heroKey = (n, part) => `pitch-${n}-hero-${part}`;
async function castCandidates(story, n, owner, log) {
  const { system, user } = castingPrompt(story);
  const reply = await chatJson({ step: 'cast', system, user, maxTokens: 12000, temperature: 0.9, reasoning: 'low' });
  fence(owner);
  const parts = cleanCasting(reply.value, story.cast);
  const usable = parts.some(candidates => candidates.length > 1);
  markCall(reply.span, usable ? { verdict: 'accepted', why: `Candidates per part: ${parts.map(candidates => candidates.length).join(', ')}. Each part's line-up is painted next.` } : { verdict: 'rejected', why: 'No usable alternatives came back; the pitch shows the cast as written.' });
  if (!usable) throw new Error('no usable alternatives came back');
  mark(null, 'sheet');
  const lineups = await Promise.all(parts.map(async (candidates, part) => {
    if (candidates.length < 2) return null;
    try {
      const art = await paint({ step: 'sheet', aspectRatio: '3:2', prompt: [
        `Casting line-up for a comic. Art style: ${story.look}`,
        `${candidates.length} different characters standing side by side with clear space between them, each shown once, full body, on a plain light background, evenly lit, facing the viewer. From left to right:`,
        ...candidates.map((candidate, index) => `${index + 1}. ${candidate.look}`),
        'They are different individuals: do not let them share a face, hair or clothes. No text, no labels, no numbers, no lettering, no speech bubbles, no borders.',
      ].join('\n') });
      const file = `lineup-${n}-${part}-${randomBytes(3).toString('hex')}.${art.ext}`;
      writeBytes(join(storyDir(SID()), 'img', file), art.bytes);
      markCall(art.span, { file, verdict: 'kept', why: `The line-up readers pick from for part ${part + 1}.` });
      return { file, mediaType: art.mediaType };
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      log({ step: 'lineup', part: part + 1, ok: false, error: String(error.message || error) });
      return null;
    }
  }));
  fence(owner);
  log({ step: 'cast', ok: true, parts: parts.map(candidates => candidates.length) });
  return parts.map((candidates, part) => ({ candidates, image: lineups[part] }));
}

export function heroVote(reader, part, option, name, address = null) {
  const story = loadStory(SID());
  const refuse = message => Object.assign(new Error(message), { status: 409 });
  if (story?.status !== 'pitch' || story.pitch.rebuilding) throw refuse('There is no pitch to vote on right now.');
  const slot = story.pitch.casting?.[part];
  if (!Number.isInteger(part) || !slot || !Number.isInteger(option) || option < 0 || option >= slot.candidates.length) throw Object.assign(new Error('Unknown part or candidate.'), { status: 400 });
  if (name !== undefined && name !== slot.candidates[option].name) throw refuse('The candidates changed. Have another look and pick again.');
  if (now() >= Date.parse(story.pitch.closesAt)) throw refuse('The vote on this pitch has just closed.');
  admit(story, heroKey(story.pitch.n, part), reader, address);
  castVote(SID(), heroKey(story.pitch.n, part), reader, option);
}

const chosenOf = story => story.genesis.result.map(row => {
  const question = story.genesis.questions.find(item => item.id === row.id);
  return { id: row.id, title: question.title, prompt: question.prompt, ...question.options[row.winner], by: row.by };
});

// Builds the story bible from the winning choices, then goes straight on to setup and chapter 1.
async function runGenesis({ owner, log }) {
  let story = loadStory(SID());
  const first = story.status === 'genesis' && Boolean(story.genesis?.result);
  const again = story.status === 'pitch' && Boolean(story.pitch?.rebuilding);
  if (!first && !again) return { skipped: true };
  const pause = reason => { const fresh = loadStory(SID()); saveStory({ ...fresh, status: 'paused', resumeTo: fresh.status === 'paused' ? fresh.resumeTo : fresh.status, error: reason }); };
  if (story.genesis.attempts >= MAX_ATTEMPTS) { pause(`The world could not be built in ${MAX_ATTEMPTS} attempts.`); return { paused: true }; }
  story.genesis.attempts += 1;
  saveStory(story);
  const choices = chosenOf(story);
  const rejected = story.pitch?.rejected || [];
  const { system, user } = builderPrompt(choices, story.foundingNote ?? story.direction, rejected, { picks: Boolean(story.heroPicks) });
  startProgress('pitch', first ? ['count', 'world', 'cast'] : ['world', 'cast'], ['count']);
  mark(null, 'genesis');
  traceNote('The founding vote, as counted', again ? `Pitch ${story.pitch.n} was voted down, so the world is built again from the same choices.` : 'These winning choices go to the world-builder.', { choices: choices.map(choice => ({ question: choice.title, winner: choice.label, decidedBy: choice.by })), ...(rejected.length ? { rejectedPitches: rejected } : {}) });
  phase('world');
  let bible = null, complaint = '', model = null;
  try {
    for (let round = 0; round < 2 && !bible; round += 1) {
      // Room to spare: the model's thinking counts against the limit, and a bible cut off
      // mid-JSON cost three paid attempts on the first live run. Low reasoning effort for the same reason.
      const reply = await chatJson({ system, user: complaint ? `${user}\n\nYour previous reply was rejected: ${complaint}. Send the full corrected JSON.` : user, maxTokens: 24000, reasoning: 'low' });
      try { bible = validateBible(reply.value); model = reply.model; markCall(reply.span, { verdict: 'accepted', why: 'The story bible passed the checks in code (title, world, rules, cast, objective).' }); } catch (error) { complaint = error.message; markCall(reply.span, { verdict: 'rejected', why: `The check in code refused it: ${complaint}` }); }
    }
    if (!bible) throw new Error(complaint);
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    log({ step: 'genesis', ok: false, error: String(error.message || error) });
    saveStory({ ...loadStory(SID()), error: `Building the world failed: ${String(error.message || error).slice(0, 300)}` });
    throw error;
  }
  fence(owner);
  story = loadStory(SID());
  saveStory({
    ...story, ...bible, error: null, builtAt: iso(), builderModel: model,
    // The drawing style the readers chose leads; the world-builder adds palette and mood.
    look: [choices.find(choice => choice.id === 'style')?.look, bible.look].filter(Boolean).join(' '),
    premise: choices.map(choice => ({ title: choice.title, label: choice.label, by: choice.by })),
    // The genre's playbook (server/genres.mjs) shapes every chapter's course and script.
    genre: choices.find(choice => choice.id === 'genre')?.genre || null,
    // "Straight into the action": no backstory on the page, and chapter 1 starts mid-scene.
    coldOpen: story.genesis.result.find(row => row.id === 'opening')?.winner === 1,
    // The founding note was for the world-builder; the narrator starts with a clean slate.
    foundingNote: story.foundingNote ?? story.direction ?? '', direction: '',
    // The cast is painted for the pitch, so readers judge the look as well as the words.
    sheet: null, sheetWanted: true,
  });
  log({ step: 'genesis', ok: true, title: bible.title });
  phase('cast');
  let casting = null;
  if (loadStory(SID()).heroPicks) {
    try { casting = await castCandidates(loadStory(SID()), (story.pitch?.n || 0) + 1, owner, log); } catch (error) {
      if (error instanceof LeaseLost) throw error;
      log({ step: 'cast', ok: false, error: String(error.message || error) });
    }
  }
  // Without candidates the pitch shows the cast as written, painted together.
  if (!casting) { mark(null, 'sheet'); await ensureSheet(owner, log); }
  fence(owner);
  // The result is a pitch: readers now vote to run with it or roll again (see decidePitch).
  story = loadStory(SID());
  const n = (story.pitch?.n || 0) + 1;
  const minutes = story.pitch?.minutes || Math.max(1, Math.min(story.genesis.minutes, PITCH_MINUTES));
  saveStory({
    ...withStatus(story, 'pitch'),
    genesis: { ...story.genesis, attempts: 0 },
    pitch: { n, minutes, openedAt: iso(), closesAt: iso(now() + minutes * 60_000), rebuilding: false, rejected, history: story.pitch?.history || [], casting },
  });
  return { pitch: n, title: bible.title };
}

// ---- the pitch -------------------------------------------------------------------------------
// What the world-builder made is an offer. Readers vote to run with it or to roll again (same
// founding choices, a different story). So that a story cannot be stuck at its start, rolling
// again gets harder each time: it needs more than half the votes on the first pitch, more
// than 60% on the second, 70%, 80%, and the fifth pitch is final. No votes keeps it open another round (nothing is painted for nobody).
const PITCH_MINUTES = 15;
const REROLL_NEEDS = [0.5, 0.6, 0.7, 0.8];
const rerollNeeds = n => REROLL_NEEDS[n - 1] ?? null; // null: this pitch cannot be rolled again
const pitchKey = n => `pitch-${n}`;

// forced: 'proceed' | 'reroll' (the director), or null to go by the votes.
function decidePitch(story, forced = null) {
  const { pitch } = story;
  const [keep, roll] = tally(SID(), pitchKey(pitch.n), 2);
  const total = keep + roll, needs = rerollNeeds(pitch.n);
  if (!total && !forced) {
    // Nobody voted on the pitch: keep it open another round. Proceeding would paint the cast and
    // write chapter 1 for no one; the director can still proceed from the desk.
    story = { ...story, pitch: { ...pitch, closesAt: iso(now() + (pitch.minutes || PITCH_MINUTES) * 60_000), extended: (pitch.extended || 0) + 1 } };
    saveStory(story);
    return story;
  }
  const byVotes = needs != null && total > 0 && roll / total > needs ? 'reroll' : 'proceed';
  const decision = forced || byVotes;
  const record = { n: pitch.n, title: story.title, tagline: story.tagline, keep, roll, needs, decision, by: forced ? 'director' : total ? 'readers' : 'nobody', at: iso() };
  const history = [...(pitch.history || []), record];
  if (decision === 'reroll') {
    story = { ...story, pitch: { ...pitch, history, rebuilding: true, rejected: [...(pitch.rejected || []), { title: story.title, tagline: story.tagline, objective: story.objective }] } };
  } else {
    story = { ...withStatus(story, 'setup'), pitch: { ...pitch, history, rebuilding: false, accepted: true } };
    if (pitch.casting?.length) {
      // Most votes wins a part; a tie goes to chance among the tied; no votes keeps the original.
      const picked = pitch.casting.map((slot, part) => {
        const counts = tally(SID(), heroKey(pitch.n, part), slot.candidates.length);
        const best = Math.max(...counts);
        const tied = counts.map((count, index) => (count === best ? index : -1)).filter(index => index >= 0);
        return { winner: best ? tied[seeded(story, 'hero', pitch.n, part) % tied.length] : 0, counts };
      });
      const cast = pitch.casting.map((slot, part) => slot.candidates[picked[part].winner]);
      const changes = pitch.casting.map((slot, part) => ({ from: slot.candidates[0], to: cast[part] })).filter(change => change.from.name !== change.to.name);
      // The cast picture is painted from the winners during setup.
      story = { ...story, cast, sheet: null, sheetWanted: false, recast: changes.length ? changes.map(change => ({ from: { name: change.from.name, nature: change.from.nature }, to: change.to })) : null, pitch: { ...story.pitch, picked } };
    }
  }
  saveStory(story);
  return story;
}

export function pitchVote(reader, choice, address = null) {
  const story = loadStory(SID());
  const refuse = message => Object.assign(new Error(message), { status: 409 });
  if (choice !== 'proceed' && choice !== 'reroll') throw Object.assign(new Error('Send "proceed" or "reroll".'), { status: 400 });
  if (story?.status !== 'pitch' || story.pitch.rebuilding) throw refuse('There is no pitch to vote on right now.');
  if (choice === 'reroll' && rerollNeeds(story.pitch.n) == null) throw refuse('This is the last pitch; it cannot be rolled again.');
  if (now() >= Date.parse(story.pitch.closesAt)) {
    // Past the deadline with votes in, the count is about to happen; with none, the pitch only
    // gets another round, so give it that here and let this vote in.
    if (tally(SID(), pitchKey(story.pitch.n), 2).some(count => count > 0)) throw refuse('The vote on this pitch has just closed.');
    saveStory({ ...story, pitch: { ...story.pitch, closesAt: iso(now() + (story.pitch.minutes || PITCH_MINUTES) * 60_000), extended: (story.pitch.extended || 0) + 1 } });
  }
  admit(story, pitchKey(story.pitch.n), reader, address);
  castVote(SID(), pitchKey(story.pitch.n), reader, choice === 'reroll' ? 1 : 0);
}

// While readers are still choosing who plays each part, the pitch must not name anyone: the
// world-builder's first choice for a part is written as "the lead", "the companion" and so on.
const partLabel = (slot, part) => `the ${String(slot?.candidates?.[0]?.role || '').toLowerCase().replace(/[^a-z -]/g, '').trim() || (part === 0 ? 'lead' : `hero ${part + 1}`)}`;
export function unnamed(story) {
  const slots = story.status === 'pitch' || story.resumeTo === 'pitch' ? story.pitch?.casting || [] : [];
  const swaps = [];
  const plain = slots.map(partLabel);
  slots.forEach((slot, part) => {
    const label = plain.filter(item => item === plain[part]).length > 1 ? `part ${part + 1}` : plain[part];
    for (const name of new Set([story.cast?.[part]?.name, ...slot.candidates.map(candidate => candidate.name)].filter(Boolean))) {
      swaps.push([name, label]);
      const first = name.split(/\s+/)[0];
      if (first.length >= 3 && first !== name) swaps.push([first, label]);
    }
  });
  swaps.sort((a, b) => b[0].length - a[0].length);
  if (!swaps.length) return value => value;
  const one = words => {
    let out = String(words);
    for (const [name, label] of swaps) out = out.replace(new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g'), label);
    // "the lead" at the start of a sentence takes a capital.
    return out.replace(/(^|[.!?]\s+)(the|part) (?=[a-z0-9])/g, (_, lead, word) => `${lead}${word[0].toUpperCase()}${word.slice(1)} `);
  };
  return value => (Array.isArray(value) ? value.map(one) : value ? one(value) : value);
}
// The idea and the prologue often say the same thing twice; then the prologue is left out.
function sameThing(a, b) {
  const words = text => new Set(String(text || '').toLowerCase().match(/[a-z]{4,}/g) || []);
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return false;
  let both = 0; for (const word of x) if (y.has(word)) both += 1;
  return both / Math.min(x.size, y.size) > 0.55;
}

function pitchView(story, reader) {
  const { pitch } = story;
  const [keep, roll] = tally(SID(), pitchKey(pitch.n), 2);
  const mine = reader ? readVote(SID(), pitchKey(pitch.n), reader) : null;
  return {
    n: pitch.n, closesAt: pitch.closesAt, rebuilding: Boolean(pitch.rebuilding), keep, roll, total: keep + roll,
    needs: rerollNeeds(pitch.n), last: rerollNeeds(pitch.n) == null, maxPitches: REROLL_NEEDS.length + 1,
    myVote: mine == null ? null : mine === 1 ? 'reroll' : 'proceed',
    sheet: story.sheet ? `/media/${SID()}/${story.sheet.file}?v=${Date.parse(story.createdAt)}` : null,
    casting: (pitch.casting || []).map((slot, part) => {
      const counts = tally(SID(), heroKey(pitch.n, part), slot.candidates.length);
      return {
        role: slot.candidates[0].role, image: slot.image ? `/media/${SID()}/${slot.image.file}` : null, total: counts.reduce((a, b) => a + b, 0),
        myVote: reader ? readVote(SID(), heroKey(pitch.n, part), reader) : null,
        candidates: slot.candidates.map((candidate, index) => ({ name: candidate.name, nature: candidate.nature, sheet: candidate.sheet || null, votes: counts[index] })),
      };
    }),
    // A pitch is judged on what the story is, so it shows more than the running story's page does.
    concept: unnamed(story)(story.concept || null), world: unnamed(story)(story.world || []), backstory: sameThing(story.concept, story.backstory) ? null : unnamed(story)(story.backstory || null),
    unnamed: Boolean(pitch.casting?.length),
    history: (pitch.history || []).map(({ n, title, keep: k, roll: r, decision, by }) => ({ n, title, keep: k, roll: r, decision, by })),
  };
}

// Director: settle the pitch now, by the votes so far or by decree.
export function settlePitch(choice = null) {
  idle();
  const story = loadStory(SID());
  if (story?.status !== 'pitch' || story.pitch.rebuilding) throw bad('There is no pitch open.');
  if (choice === 'reroll' && rerollNeeds(story.pitch.n) == null) throw bad('This is the last pitch; it cannot be rolled again.');
  const next = decidePitch(story, choice === 'proceed' || choice === 'reroll' ? choice : null);
  if (next.status === 'pitch' && !next.pitch.rebuilding) throw bad('Nobody has voted on this pitch yet, so it stays open. Proceed or roll again to call it yourself.');
  return next.status === 'pitch' ? dispatch('genesis', { pitch: next.pitch.n + 1 }, runGenesis) : dispatch('setup', {}, runSetup);
}

// One answer per reader per question, changeable until the vote closes.
export function genesisVote(reader, questionId, option, label, address = null) {
  const story = loadStory(SID());
  const refuse = message => Object.assign(new Error(message), { status: 409 });
  if (typeof questionId !== 'string' || typeof option !== 'number') throw Object.assign(new Error('Send the question as text and the option as a number.'), { status: 400 });
  if (story?.status !== 'genesis' || story.genesis.result) throw refuse('The founding vote is closed.');
  if (story.genesis.fresh === 'wanted') throw refuse('The options for this vote are still being written. Try again in a minute.');
  const question = story.genesis.questions.find(item => item.id === questionId);
  if (!question || !Number.isInteger(option) || option < 0 || option >= question.options.length || question.options[option].removed) throw Object.assign(new Error('Unknown question or option.'), { status: 400 });
  if (label !== undefined && label !== question.options[option].label) throw refuse('The options changed. Have another look and vote again.');
  if (now() >= Date.parse(story.genesis.closesAt)) {
    // Same rule as a chapter poll: past the deadline with votes in, the count is about to happen.
    if (story.genesis.questions.some(item => tally(SID(), genesisKey(item.id), item.options.length).some(count => count > 0))) throw refuse('The founding vote has just closed.');
    saveStory({ ...story, genesis: { ...story.genesis, closesAt: iso(now() + story.genesis.minutes * 60_000), extended: story.genesis.extended + 1 } });
  }
  admit(story, genesisKey(questionId), reader, address);
  castVote(SID(), genesisKey(questionId), reader, option);
  genesisCache.at = 0;
}

// ---- readers' own ideas -----------------------------------------------------------------------
// During the founding vote a reader may add an option of their own to any question (an art
// style, a place, a character...). It appears for everyone, and can be voted on, once the
// director has approved it on the desk; nothing a stranger typed is shown unreviewed.
const MAX_OPTIONS = 9;            // per question, presets included
const SUGGESTIONS_PER_READER = 4; // per founding vote
const SUGGESTIONS_PER_ADDRESS = 8;

export function suggest(reader, questionId, label, detail, address = null) {
  const story = loadStory(SID());
  const refuse = (message, status = 409) => Object.assign(new Error(message), { status });
  if (story?.status !== 'genesis' || story.genesis.result) throw refuse('The founding vote is closed.');
  if (story.genesis.fresh === 'wanted') throw refuse('The options for this vote are still being written. Try again in a minute.');
  const question = story.genesis.questions.find(item => item.id === questionId);
  if (!question) throw refuse('Unknown question.', 400);
  const clean = { label: text(label, 60), detail: text(detail, 160) };
  if (clean.label.length < 3) throw refuse('Give your idea a name of at least 3 characters.', 400);
  const all = story.genesis.suggestions || [];
  const mark = address == null ? null : addressMark(story, address);
  if (all.filter(item => item.reader === reader).length >= SUGGESTIONS_PER_READER) throw refuse(`You have used your ${SUGGESTIONS_PER_READER} suggestions for this vote.`, 429);
  if (mark && all.filter(item => item.mark === mark).length >= SUGGESTIONS_PER_ADDRESS) throw refuse('Too many suggestions have come from your network.', 429);
  if (all.filter(item => item.state === 'pending').length >= 60) throw refuse('The director has a full inbox. Try again later.', 429);
  const same = value => value.toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (question.options.some(option => same(option.label) === same(clean.label)) || all.some(item => item.question === questionId && item.state === 'pending' && same(item.label) === same(clean.label))) throw refuse('That idea is already there.');
  if (question.options.filter(option => !option.removed).length >= MAX_OPTIONS) throw refuse('This question is full.');
  const id = randomBytes(6).toString('hex');
  saveStory({ ...story, genesis: { ...story.genesis, suggestions: [...all, { id, question: questionId, ...clean, reader, mark, at: iso(), state: 'pending' }] } });
  return id;
}

// Director: approve (it becomes an option), reject, or take an approved one off the ballot again.
export function moderate(id, verdict) {
  const story = loadStory(SID());
  if (story?.status !== 'genesis' || story.genesis.result) throw bad('The founding vote is closed.');
  const all = story.genesis.suggestions || [];
  const item = all.find(entry => entry.id === id);
  if (!item) throw bad('Unknown suggestion.', 404);
  const questions = story.genesis.questions.map(question => ({ ...question, options: [...question.options] }));
  const question = questions.find(entry => entry.id === item.question);
  let next = { ...item };
  if (verdict === 'approve' && item.state === 'pending') {
    if (question.options.filter(option => !option.removed).length >= MAX_OPTIONS) throw bad('That question already has its maximum number of options.');
    // For the art question the reader's words are also what the painter is told.
    question.options.push({ label: item.label, detail: item.detail, by: 'reader', ...(question.id === 'style' ? { look: `${item.label}. ${item.detail}` } : {}) });
    next = { ...item, state: 'approved', option: question.options.length - 1 };
  } else if (verdict === 'reject' && item.state === 'pending') {
    next = { ...item, state: 'rejected' };
  } else if (verdict === 'reject' && item.state === 'approved') {
    question.options[item.option] = { ...question.options[item.option], removed: true };
    next = { ...item, state: 'removed' };
  } else throw bad('Nothing to do for that suggestion.');
  saveStory({ ...story, genesis: { ...story.genesis, questions, suggestions: all.map(entry => (entry.id === id ? next : entry)) } });
  genesisCache.at = 0;
  return next;
}

// The founding ballot for the page (and, with every count, for the director).
const genesisCache = { at: 0, counts: null };
function genesisView(story, reader) {
  const { questions, result } = story.genesis;
  if (!genesisCache.counts || now() - genesisCache.at > 2000 || genesisCache.for !== story.createdAt) {
    genesisCache.counts = questions.map(question => tally(SID(), genesisKey(question.id), question.options.length));
    genesisCache.at = now(); genesisCache.for = story.createdAt;
  }
  return {
    closesAt: story.genesis.closesAt, extended: story.genesis.extended, closed: Boolean(result), writing: story.genesis.fresh === 'wanted',
    voters: Math.max(0, ...genesisCache.counts.map(row => row.reduce((a, b) => a + b, 0))),
    questions: questions.map((question, index) => {
      const counts = result ? result[index].counts : genesisCache.counts[index];
      return {
        id: question.id, title: question.title, prompt: question.prompt,
        // The painter's notes on an art style stay behind. `gone` options keep their place so votes still line up.
        options: question.options.map((option, i) => ({ label: option.label, detail: option.detail, votes: counts[i] || 0, ...(option.by === 'reader' ? { reader: true } : {}), ...(option.removed ? { gone: true } : {}) })),
        total: counts.reduce((a, b) => a + b, 0),
        pending: reader && !result ? (story.genesis.suggestions || []).filter(item => item.question === question.id && item.reader === reader && item.state === 'pending').map(item => item.label) : [],
        canSuggest: !result && question.options.filter(option => !option.removed).length < MAX_OPTIONS,
        myVote: reader ? readVote(SID(), genesisKey(question.id), reader) : null,
        winner: result ? result[index].winner : null, by: result ? result[index].by : null,
      };
    }),
  };
}

async function runSetup({ owner, log }) {
  let story = loadStory(SID());
  if (story.current >= 1) { // setup already happened; never roll the story back to chapter 1
    saveStory(withStatus(story, 'running'));
    return runChapter({ owner, log });
  }
  story.setupAttempts += 1;
  saveStory(story);
  if (story.novel) return runNovelSetup({ owner, log });
  if (!progress) startProgress('founding', story.sheet ? ['write', 'paint', 'publish'] : ['cast', 'write', 'paint', 'publish']);
  if (story.recast?.length) {
    // The readers recast a part: the story's own words must name the people they chose.
    const { system, user, fields } = recastPrompt(story, story.recast);
    let words = null;
    try {
      const reply = await chatJson({ step: 'cast', system, user, maxTokens: 8000, temperature: 0.2, reasoning: 'low' });
      fence(owner);
      const ok = Object.keys(fields).every(key => !fields[key] || (typeof reply.value?.[key] === 'string' && reply.value[key].trim().length > 10));
      if (ok) words = Object.fromEntries(Object.keys(fields).filter(key => fields[key]).map(key => [key, text(reply.value[key], 1000)]));
      markCall(reply.span, ok ? { verdict: 'accepted', why: 'The story\'s own words now name the heroes the readers picked.' } : { verdict: 'rejected', why: 'Fields were missing; the names are swapped in by code instead.' });
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      log({ step: 'recast', ok: false, error: String(error.message || error) });
    }
    if (!words) {
      // Better the right names with the odd wrong "she" than the wrong hero altogether.
      const swap = value => story.recast.reduce((out, change) => out.split(change.from.name).join(change.to.name).split(change.from.name.split(' ')[0]).join(change.to.name.split(' ')[0]), value);
      words = Object.fromEntries(Object.keys(fields).filter(key => fields[key]).map(key => [key, swap(fields[key])]));
    }
    story = { ...loadStory(SID()), ...words, recast: null, recastDone: story.recast.map(change => `${change.from.name} -> ${change.to.name}`) };
    saveStory(story);
    log({ step: 'recast', ok: true });
  }
  // The character model sheet: painted once, then passed as a reference to every scene so the
  // cast looks the same in chapter 12 as in chapter 1 (the auto-story trick).
  // Two tries, then the story starts without a sheet rather than not at all.
  for (let round = 0; round < 2 && !story.sheet && story.setupAttempts <= 2; round += 1) {
    try {
      if (!progress) startProgress('founding', ['cast', 'write', 'paint', 'publish']);
      phase('cast');
      mark(null, 'sheet');
      const sheet = await paint({ prompt: sheetPrompt(story), aspectRatio: '3:2' });
      fence(owner);
      // A name of its own: pictures are cached by address for a year, and the story folder is reused by the next story.
      const file = `sheet-${randomBytes(3).toString('hex')}.${sheet.ext}`;
      writeBytes(join(storyDir(SID()), 'img', file), sheet.bytes);
      markCall(sheet.span, { file, verdict: 'kept', why: 'The cast sheet: sent along with every panel so the heroes look the same.' });
      story = { ...loadStory(SID()), sheet: { file, mediaType: sheet.mediaType } };
      saveStory(story);
      log({ step: 'sheet', ok: true, cost: sheet.cost });
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      story = { ...loadStory(SID()), setupError: String(error.message || error).slice(0, 400) };
      saveStory(story);
      log({ step: 'sheet', ok: false, error: String(error.message || error) });
    }
  }
  fence(owner);
  if (!loadChapter(SID(), 1)) saveChapter(SID(), { n: 1, state: 'generating', attempts: 0, errors: [], createdAt: iso(), chosen: null });
  saveStory({ ...withStatus(loadStory(SID()), 'running'), current: 1 });
  return runChapter({ owner, log });
}

async function runChapter({ owner, log }) {
  let story = loadStory(SID());
  let chapter = loadChapter(SID(), story.current);
  if (!chapter || chapter.state !== 'generating') return { skipped: true };
  chapter.attempts += 1;
  saveChapter(SID(), chapter);
  if (!progress) startProgress('chapter', chapter.chosen ? ['tally', 'write', 'paint', 'publish'] : ['write', 'paint', 'publish'], ['tally']);
  progress.chapter = chapter.n;
  const pauseStory = reason => { const fresh = loadStory(SID()); saveStory({ ...fresh, status: 'paused', resumeTo: fresh.status === 'paused' ? fresh.resumeTo : fresh.status, error: reason }); };
  // Checked before any model call: a job that keeps dying with its instance must not retry (and pay) forever.
  if (!chapter.script && chapter.attempts > MAX_ATTEMPTS) {
    pauseStory(`Chapter ${chapter.n} could not be written in ${MAX_ATTEMPTS} attempts.`);
    return { chapter: chapter.n, paused: true };
  }
  mark(chapter.n, 'tally');
  if (chapter.chosen) {
    const chosen = chapter.chosen;
    traceNote('What the readers decided, and the dice', `${chosen.by === 'director' ? 'The director decided' : chosen.by === 'narrator' ? 'Nobody voted, so the narrator picks' : 'The vote decided'}. The d20 rolled ${chosen.d20}: ${chosen.outcome}. Both are fixed before anything is written.`, { decided: chosen.picks?.length ? chosen.picks.map(pick => ({ question: pick.about, winner: pick.label, votes: `${pick.votes} of ${pick.total}` })) : { action: chosen.label, detail: chosen.detail, votes: chosen.votes == null ? null : `${chosen.votes} of ${chosen.total}` }, decidedBy: chosen.by, d20: chosen.d20, outcome: chosen.outcome });
  } else if (!chapter.script) traceNote('A first chapter', 'There is no vote before chapter 1: it starts from the opening situation of the story bible.');
  if (chapter.attempts > 1) traceNote(`Attempt ${chapter.attempts} of ${MAX_ATTEMPTS}`, `An earlier job for this chapter stopped before it finished. This one picks up where that left off: ${chapter.script ? 'the script is kept' : 'the script is written again'}${chapter.images?.some(Boolean) ? `, ${chapter.images.filter(Boolean).length} finished picture(s) are kept` : ''}.`);
  const fail = (step, error) => {
    chapter.partial = loadChapter(SID(), chapter.n)?.partial || chapter.partial; // the steps finished on the way stay kept
    chapter.errors = [...(chapter.errors || []), { step, at: iso(), error: String(error.message || error).slice(0, 400) }].slice(-10);
    saveChapter(SID(), chapter);
    log({ step, ok: false, error: String(error.message || error) });
  };

  // 1. Write. Code validates the script; one inline retry with the validator's complaint.
  if (!chapter.script) {
    try {
      phase('write');
      mark(chapter.n, 'write');
      const written = story.novel ? await writeNovel(story, chapter) : pipelineOf(story) !== 'full' ? await writeLean(story, chapter) : await writeScript(story, chapter);
      fence(owner);
      chapter.script = written.script;
      delete chapter.partial;
      chapter.textModel = written.model;
      chapter.usedNote = written.note;
      chapter.plan = written.plan;
      chapter.level = written.level;
      chapter.levelLink = written.levelLink;
      chapter.sceneStart = written.sceneStart;
      saveChapter(SID(), chapter);
      log({ step: 'write', ok: true, cost: written.cost, model: written.model, checks: written.checks });
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      fail('write', error);
      // A failure is not tried again by itself: trying the same thing again mostly fails the same
      // way and pays again. The story pauses with the reason; the director resumes it once fixed.
      pauseStory(`Chapter ${chapter.n} could not be written: ${String(error.message || error).slice(0, 300)}`);
      traceNote('Stopped, not tried again', 'The chapter failed, so the story is paused instead of paying for another try. Resume it on the desk once the cause is fixed; every finished step is kept.', { error: String(error.message || error).slice(0, 400) });
      throw error;
    }
  }

  // 2. Paint, one picture per panel. Panel 1 (the wide establishing shot) goes first; panels 2
  //    and 3 are then painted side by side with the model sheet and panel 1 as references, so
  //    cast, clothes, place and light stay the same across the page. Each finished picture is
  //    saved at once, so a restarted job only paints what is missing.
  if (!chapter.artDone && story.novel) {
    // Novel mode paints ONE picture per chapter, a 2 x 2 grid of the pages' pictures, and cuts it
    // apart (Lorentz 2026-12-13: reinstate the pictures, stay around $0.50 a chapter). With
    // story.novel.paint === false the pages show what each picture will show instead.
    phase('paint', { panels: chapter.script.panels.map(panel => (panel.picture ? 'waiting' : 'done')) });
    mark(chapter.n, 'paint');
    if (story.novel.paint !== false && chapter.script.panels.some(panel => panel.picture)) {
      story = await ensureSheet(owner, log);
      await paintNovel(story, chapter, fail, log);
      fence(owner);
    } else traceNote('No paint', 'Painting is off for this story; its pages show what each picture will show instead.', null, 'paint');
    chapter.images = chapter.images || chapter.script.panels.map(() => null);
    // No picture check: a page's words sit under its picture, so there are no faces to keep
    // clear, and the check cost more than the painting (4 looks, $0.13, on The Cold Tin ch1).
    chapter.visions = chapter.visions && chapter.visions.length === chapter.script.panels.length && chapter.visions.every(Boolean) ? chapter.visions : chapter.script.panels.map(() => ({ subjects: [], anatomy: [], skipped: true }));
    chapter.artDone = true;
    saveChapter(SID(), chapter);
  }
  if (!chapter.artDone) {
    story = await ensureSheet(owner, log);
    const images = chapter.images || chapter.script.panels.map(() => null);
    const visions = chapter.visions || chapter.script.panels.map(() => null);
    const lean = pipelineOf(story) !== 'full';
    const studio = pipelineOf(story) === 'v3';
    const budget = { edits: studio ? STUDIO_EDITS : LEAN_EDITS };
    const paintPanel = async index => {
      if (images[index] || chapter.attempts > MAX_ATTEMPTS) return;
      const done = lean ? await paintLean(story, chapter, index, images[0], fail, log, budget) : await paintChecked(story, chapter, index, images[0], fail, log);
      fence(owner);
      if (!done) return;
      images[index] = done.image;
      visions[index] = done.vision;
      chapter.images = images;
      chapter.visions = visions;
      saveChapter(SID(), chapter);
      log({ step: 'paint', panel: index + 1, ok: true, paints: done.paints });
    };
    phase('paint', { panels: images.map(image => (image ? 'done' : 'waiting')) });
    mark(chapter.n, 'paint');
    await paintPanel(0);
    await Promise.all(images.slice(1).map((_, offset) => paintPanel(offset + 1)));
    fence(owner);
    // v3: the chief check looks at the whole chapter at once, with the sets, for breaks between pictures.
    if (studio && !chapter.chiefDone && images.every(Boolean)) {
      phase('paint', { panels: images.map(() => 'checking') });
      await chiefCheck(story, chapter, images, visions, budget, log, fail);
      fence(owner);
      chapter.chiefDone = true;
      chapter.images = images;
      chapter.visions = visions;
      saveChapter(SID(), chapter);
    }
    // Fallbacks: a panel without its own picture borrows panel 1's; a chapter with no picture
    // at all runs over the previous chapter's art and says so. A chapter is never skipped.
    chapter.images = images;
    if (images.some(image => !image)) traceNote(images.some(Boolean) ? 'A panel has no picture of its own' : 'No picture could be painted', images.some(Boolean) ? `Panel ${images.map((image, index) => (image ? null : index + 1)).filter(Boolean).join(' and ')} failed every try, so the page shows panel 1's picture there.` : 'Every paint failed, so the chapter runs over the previous chapter\'s art and says so. A chapter is never skipped.', null, 'paint');
    if (!images.some(Boolean)) {
      chapter.artLate = true;
      const previous = loadChapter(SID(), chapter.n - 1);
      chapter.images = images.map((_, index) => previous?.images?.[index] || previous?.images?.[0] || null);
      chapter.visions = previous?.visions || null;
    }
    chapter.artDone = true;
    saveChapter(SID(), chapter);
  }

  // 2b. Look at any picture that was not looked at while painting (a restarted job, borrowed
  //     art). Without an answer the lettering stays outside the picture, covering nothing.
  if (!chapter.visions || chapter.visions.some((vision, index) => !vision && chapter.images?.[index])) {
    mark(chapter.n, 'look');
    const old = chapter.visions || [];
    chapter.visions = await Promise.all(chapter.script.panels.map((_, index) => old[index] || look(loadStory(SID()), chapter, index, log)));
    fence(owner);
    saveChapter(SID(), chapter);
  }

  // 3. Publish and open the poll, or hold the chapter for the director when approval is on.
  mark(chapter.n, 'publish');
  phase('publish');
  fence(owner);
  story = loadStory(SID());
  if (story.review) {
    chapter.state = 'review';
    chapter.draftAt = iso();
    saveChapter(SID(), chapter);
    traceNote('Held for the director', 'Approval is switched on, so the chapter waits on the desk as a draft instead of going out.');
    return { chapter: chapter.n, published: false, awaitingReview: true };
  }
  publish(story, chapter);
  traceNote(chapter.state === 'closed' ? 'Published, the last chapter' : 'Published, the poll is open', chapter.state === 'closed' ? 'The story ends here; there is no poll.' : `Readers can vote until ${chapter.closesAt}. The chapter's facts, consequences and the state of the world are carried into the next chapter.`, { carriedForward: { facts: chapter.script.facts || [], consequences: chapter.script.consequences || [], state: chapter.script.state || null, newFigures: (chapter.script.extras || []).map(extra => extra.name) } });
  return { chapter: chapter.n, published: true, artLate: Boolean(chapter.artLate) };
}

// Opens the poll (the last chapter has none) and records the chapter's facts for later chapters.
function publish(story, chapter) {
  const last = isLast(story, chapter.n);
  chapter.state = last ? 'closed' : 'open';
  chapter.publishedAt = iso();
  if (!last) chapter.closesAt = iso(now() + story.pollMinutes * 60_000);
  saveChapter(SID(), chapter);
  saveStory({
    ...(last ? { ...story, status: 'ended', resumeTo: undefined } : withStatus(story, 'running')),
    ...sceneAfter(story, chapter),
    nextNote: chapter.usedNote && chapter.usedNote === story.nextNote ? '' : story.nextNote,
    facts: [...story.facts, ...(chapter.script.facts || [])].slice(-40),
    state: chapter.script.state || story.state || null,
    extras: keepPeople(story.extras, chapter.script.extras),
    marks: [...(story.marks || []), ...(chapter.script.consequences || []).map(text => ({ n: chapter.n, text }))].slice(-30),
    ...(chapter.script.ledger ? { ledger: chapter.script.ledger } : {}),
    ...(story.novel && chapter.script.memory ? { novel: { ...story.novel, memory: chapter.script.memory, ...(chapter.script.atlas?.map ? { atlas: chapter.script.atlas.map } : {}) } } : {}),
  });
}

// The floor plan a chapter used goes back on the story with the lasting changes the chapter
// made to the place, and where everyone stood in its last panel is where the next one begins.
function sceneAfter(story, chapter) {
  if (!chapter.level) return {};
  const marks = [...(chapter.level.marks || []).filter(mark => mark.n !== chapter.n), ...(chapter.script.changes || []).map(change => ({ ...change, n: chapter.n }))].slice(-12);
  const level = { ...chapter.level, marks };
  const who = (chapter.script.panels.at(-1)?.stage?.who || []).map(({ name, area, spot }) => ({ name, area, spot }));
  const all = { ...(story.levels || {}), [level.id]: level };
  // The plan the heroes left gets its side of the join too.
  const link = chapter.levelLink;
  if (link && all[link.from.level]) all[link.from.level] = { ...all[link.from.level], exits: all[link.from.level].exits.map(exit => (exit.id === link.from.exit ? { ...exit, leads: link.to.level, leadsIn: chapter.n } : exit)) };
  const levels = Object.fromEntries(Object.entries(all).slice(-12));
  return { levels, scene: who.length ? { n: chapter.n, level: level.id, who } : story.scene || null };
}
// For the desk: every area with its camera side spelled out, chosen or worked out.
const withViews = level => {
  const tags = tagsOf(level), tag = (list, key, value) => list.find(item => item[key] === value)?.tag;
  return { ...level, areas: level.areas.map(area => ({ ...area, view: viewSide(level, area.id), tag: tag(tags.areas, 'area', area) })), exits: level.exits.map(exit => ({ ...exit, tag: tag(tags.exits, 'exit', exit) })), things: (level.things || []).map(thing => ({ ...thing, tag: tag(tags.things, 'thing', thing) })), marks: (level.marks || []).map(mark => ({ ...mark, tag: tag(tags.marks, 'mark', mark) })) };
};
// Where a chapter begins: the scene the chapter before it left. A chapter that is written again
// starts from where it started the first time, not from its own ending.
const sceneBefore = (story, chapter) => (chapter.sceneStart !== undefined ? chapter.sceneStart : story.scene && story.scene.n < chapter.n ? story.scene : null);

// Paints every panel of the current chapter again without touching its state (admin: "repaint").
// With `only` (a panel index) just that panel is painted again, and `wish` is the director's
// own words to the painter about what to change.
async function runRepaint({ owner, log }, n = null, only = null, wish = '') {
  const story = await ensureSheet(owner, log);
  const chapter = loadChapter(SID(), n || story.current);
  if (!chapter?.script) return { skipped: true };
  if (chapter.script.novel) {
    // A picture-book chapter is repainted whole: its pictures are one sheet.
    let failed = null;
    await paintNovel(story, chapter, (step, error) => { failed = error; }, log);
    fence(owner);
    if (failed) throw failed;
    saveChapter(SID(), { ...loadChapter(SID(), chapter.n), images: chapter.images, grid: chapter.grid, visions: chapter.visions || chapter.script.panels.map(() => ({ subjects: [], anatomy: [], skipped: true })) });
    return { chapter: chapter.n, repainted: chapter.images.filter(Boolean).length };
  }
  if (only != null && !chapter.script.panels[only]) return { skipped: true };
  const images = chapter.script.panels.map(() => null);
  const looked = chapter.script.panels.map(() => null);
  const fail = (step, error) => log({ step, ok: false, error: String(error.message || error) });
  mark(chapter.n, 'repaint');
  traceNote(only == null ? 'The director asked for new pictures' : `The director asked for panel ${only + 1} again`, `${only == null ? 'Every panel of this chapter is painted again from the same script.' : 'Only this panel is painted again, from the same script; the others stay.'}${wish ? ` The director's words to the painter: ${wish}` : ''} A panel whose new picture fails keeps its old one.`);
  const paintPanel = async index => {
    const done = await paintChecked(story, chapter, index, only == null ? images[0] : chapter.images?.[0] || null, fail, log, 'repaint', wish);
    if (done) { images[index] = done.image; looked[index] = done.vision; }
  };
  if (only != null) await paintPanel(only);
  else {
    await paintPanel(0);
    await Promise.all(images.slice(1).map((_, offset) => paintPanel(offset + 1)));
  }
  fence(owner);
  if (!images.some(Boolean)) throw new Error(only == null ? 'The painter failed for every panel; the old art is kept.' : 'The painter failed; the old picture is kept.');
  // A panel that failed keeps its old picture.
  const merged = images.map((image, index) => image || chapter.images?.[index] || null);
  const visions = looked.map((vision, index) => vision || chapter.visions?.[index] || null);
  const fresh = loadChapter(SID(), chapter.n); // the director may have edited the text meanwhile
  saveChapter(SID(), { ...fresh, images: merged, visions, artLate: false, artDone: true });
  return { chapter: chapter.n, repainted: images.filter(Boolean).length };
}

// Everyone who is not a lead, by name, with the look they were first given: a look is never
// replaced by a later chapter's (that is how Mera changed face from chapter to chapter).
export function keepPeople(known = {}, extras = []) {
  const out = { ...(known || {}) };
  const have = new Set(Object.keys(out).map(name => name.toLowerCase()));
  for (const extra of extras || []) if (extra?.name && extra?.look && !have.has(extra.name.toLowerCase())) { out[extra.name] = extra.look; have.add(extra.name.toLowerCase()); }
  return Object.fromEntries(Object.entries(out).slice(-40));
}
// Lorentz 2026-12-19: "The moment a character is shown a second time, she needs to be sourced
// from the first drawing", and whatever that drawing made up becomes the character. So the canon
// of someone off the cast sheet is the chapter that first pictured them (story.drawn, or the
// earliest chapter whose pictures name them). Returns one entry per canon chapter (at most two),
// each { n, who, cell, previous, image }; the previous chapter's sheet is already sent, so its
// entry carries no image.
const CELLS = ['top left', 'top right', 'bottom left', 'bottom right'];
// The cell of a chapter's sheet that shows this person: their name in a picture's description
// first, else a pictured page the map says they are on (older chapters' pictures say "an older
// woman in an apron", not the name).
function cellShowing(other, name) {
  if (!other?.grid || !other.script?.panels) return null;
  const pictured = other.script.panels.map((panel, index) => (panel.picture && other.images?.[index] ? index : -1)).filter(index => index >= 0).slice(0, 4);
  let k = pictured.findIndex(index => namedIn(other.script.panels[index].picture, name));
  if (k < 0) k = pictured.findIndex(index => (other.script.atlas?.pages?.[index]?.who || []).some(who => namedIn(who, name) || namedIn(name, who)));
  return k >= 0 ? CELLS[k] : null;
}
function firstDrawing(name, upTo) {
  for (let n = 1; n <= upTo; n += 1) { const cell = cellShowing(loadChapter(SID(), n), name); if (cell) return { n, cell }; }
  return null;
}
const cellOf = (n, name) => cellShowing(loadChapter(SID(), n), name) || CELLS[0];
function peopleReference(story, chapter, names, previousN = null) {
  const byChapter = new Map();
  for (const name of names) {
    const known = Object.entries(story.drawn || {}).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
    const first = known ? { n: known, cell: cellOf(known, name) } : firstDrawing(name, Math.max(story.current || 0, chapter.n));
    if (!first || first.n === chapter.n || !first.cell) continue;
    const entry = byChapter.get(first.n) || { n: first.n, who: [], cells: [] };
    entry.who.push(name); entry.cells.push(first.cell);
    byChapter.set(first.n, entry);
  }
  const out = [];
  for (const entry of [...byChapter.values()].sort((a, b) => a.n - b.n)) {
    const cell = [...new Set(entry.cells)].join(' and ');
    if (entry.n === previousN) { out.push({ n: entry.n, who: entry.who, cell, previous: true }); continue; }
    if (out.filter(one => !one.previous).length >= 2) continue;
    const other = loadChapter(SID(), entry.n);
    const art = artReference(other.grid, `chapter ${entry.n}'s pictures, the first drawing of ${entry.who.join(' and ')}`);
    if (art.length) out.push({ n: entry.n, who: entry.who, cell, previous: false, image: art[0] });
  }
  return out;
}
const sheetReference = story => {
  if (!story.sheet) return [];
  try { return [{ bytes: readFileSync(join(storyDir(SID()), 'img', story.sheet.file)), mediaType: story.sheet.mediaType, file: story.sheet.file, what: 'the cast sheet' }]; } catch { return []; }
};
const MEDIA = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const artReference = (image, what = 'panel 1 of this chapter, for place and light') => {
  try { return [{ bytes: readFileSync(join(storyDir(SID()), 'img', image.file)), mediaType: MEDIA[image.file.split('.').pop()] || 'image/png', file: image.file, what }]; } catch { return []; }
};
// Saves the painter's original (kept as the reference for later panels) and, when it is a JPEG,
// copies cropped to the panel's shape at the widths the page shows. Returns the image record.
const artId = (n, index) => `c${String(n).padStart(4, '0')}-p${index + 1}-${randomBytes(3).toString('hex')}`;
function saveArt(n, index, art, wide = index === 0) {
  const base = art.id || artId(n, index);
  const dir = join(storyDir(SID()), 'img');
  const file = `${base}.${art.ext}`;
  writeBytes(join(dir, file), art.bytes);
  let variants = [];
  try {
    variants = (makeVariants(art.bytes, wide ? 16 / 9 : 4 / 5) || []).map(variant => {
      const name = `${base}-w${variant.w}.jpg`;
      writeBytes(join(dir, name), variant.bytes);
      return { file: name, w: variant.w, h: variant.h, bytes: variant.bytes.length };
    });
  } catch (error) { console.error('resizing failed, serving the original', error); }
  return { file, bytes: art.bytes.length, variants, model: art.model || null, costUsd: art.cost ?? null };
}

// Moving effects for the four pictures of a novel sheet, from one look at the sheet. Returns
// [{ fx, water, energy }] in reading order, or null when the look failed (the pages then show still pictures).
// The picture check's boxes around index entries (server/glossary.mjs), kept only for terms the
// chapter's index has, one box per term, as fractions of the picture.
function cleanMarks(raw, entries) {
  const out = [];
  for (const mark of Array.isArray(raw) ? raw : []) {
    const entry = entries.find(one => indexKey(one.term) === indexKey(mark?.term) || (one.also || []).some(word => indexKey(word) === indexKey(mark?.term)));
    const box = mark?.box;
    if (!entry || out.some(one => one.term === entry.term)) continue;
    if (!Array.isArray(box) || box.length !== 4 || !box.every(value => Number.isFinite(value) && value >= 0 && value <= 1) || box[2] <= box[0] || box[3] <= box[1]) continue;
    out.push({ term: entry.term, box: box.map(value => Math.round(value * 1000) / 1000) });
  }
  return out.slice(0, 3);
}
const sheetEffects = () => EFFECTS.filter(kind => !['shake', 'flash', 'none'].includes(kind));
async function lookSheet(art, count, cast = [], index = null, describe = []) {
  const entries = index?.entries || [];
  try {
    const copy = makeCopy(art.bytes, 1600, 900);
    const image = copy ? { bytes: Buffer.from(copy.bytes), mediaType: 'image/jpeg', what: 'the sheet of four pictures' } : { bytes: art.bytes, mediaType: art.mediaType, what: 'the sheet of four pictures' };
    const reply = await chatJson({
      step: 'look', model: modelOf('vision').id, reasoning: 'low', temperature: 0, maxTokens: 4000, image, tag: { grid: true, effects: true }, // the story's vision model: flash-lite missed faces and mixed up places (about $0.03)
      system: [
        'This sheet holds four illustrations in a 2 by 2 grid: top left, top right, bottom left, bottom right. A web page will lay gentle moving effects over each picture to make it feel alive: atmosphere only, never distracting.',
        `For each picture choose "effect": one of ${sheetEffects().join(', ')}, or "none". Pick what the painting itself shows: falling rain or snow, mist or fog, drifting dust or ash, embers over a fire, sparks, fireflies, the glare of a strong light, a flame that flickers, frost on glass, a wet sheen, darkness. "none" when nothing in it would move.`,
        'ALL positions are fractions of the WHOLE SHEET (0,0 its top left corner, 1,1 its bottom right), so a picture in the top right has x above 0.5 and y below 0.5.',
        '"at": [x, y], where the effect comes from, for embers, sparks, glare, flicker and fireflies; otherwise null. "wind": "left", "right" or null, the way smoke, rain or mist drifts. "color": "#rrggbb" of embers, sparks or fireflies as painted, else null.',
        '"water": [x0, y0, x1, y1], a box around running or rippling water (a stream, river, sea, a pouring pan) so it can shimmer; null if there is none.',
        '"energy": "calm", "tense" or "frantic", the mood of the picture.',
        '"faces": every visible face, so speech bubbles never cover one: { "name": "who it is, from the cast if you can tell, else a short description", "box": [x0, y0, x1, y1] }, the box around the whole head, hair to chin and ear to ear.',
        '"details": up to 4 things the reader must still see when speech bubbles are laid over the picture, besides faces: hands holding or doing something, the object the moment is about, a gesture, a sign or a letter. { "what": "a few words", "box": [x0, y0, x1, y1] }, the box tight around it. [] when the faces are all that matters.',
        marksAsk(entries, index?.pictured || []),
        describe.length ? `"people" (at the top level, beside "pictures"): these people are drawn here for the first time, and every later picture will copy how they look here. Describe each exactly as painted: { "name": "", "look": "at most 35 words: woman or man, apparent age, build, face, hair colour and style, clothes with their colours, anything distinctive", "box": [x0, y0, x1, y1] around that whole person in the picture named, head to feet as far as visible, as fractions of the WHOLE SHEET }. ${describe.map(one => `${one.name} (the ${one.cell} picture)`).join('; ')}.` : '',
        `Reply with one JSON object only: { "pictures": [ { "effect": "", "at": null, "wind": null, "color": null, "water": null, "energy": "calm", "faces": [], "details": []${entries.length ? ', "marks": []' : ''} } ] } with four entries in reading order.`,
      ].filter(Boolean).join('\n'),
      user: `The sheet is attached.${cast.length ? ` The people who may appear: ${cast.map(member => `${member.name} (${String(member.look || '').slice(0, 120)})`).join('; ')}.` : ''}`,
    });
    const list = Array.isArray(reply.value?.pictures) ? reply.value.pictures : [];
    markCall(reply.span, { verdict: 'kept', why: `Moving effects for the ${count} pictures: ${list.slice(0, count).map(one => one?.effect || 'none').join(', ')}.` });
    // The model answers in sheet fractions; each picture's own fractions come from its quarter.
    const local = (k, x, y) => [Math.round(Math.max(0, Math.min(1, (x - (k % 2) * 0.5) * 2)) * 1000) / 1000, Math.round(Math.max(0, Math.min(1, (y - Math.floor(k / 2) * 0.5) * 2)) * 1000) / 1000];
    const inCell = (k, raw) => (Array.isArray(raw) && raw.length === 4 && raw.every(Number.isFinite) ? [...local(k, raw[0], raw[1]), ...local(k, raw[2], raw[3])] : raw);
    for (const [k, one] of list.entries()) {
      if (!one || typeof one !== 'object') continue;
      if (Array.isArray(one.at) && one.at.length === 2 && one.at.every(Number.isFinite)) one.at = local(k, one.at[0], one.at[1]);
      one.water = inCell(k, one.water);
      if (Array.isArray(one.faces)) one.faces = one.faces.map(face => ({ ...face, box: inCell(k, face?.box) }));
      if (Array.isArray(one.details)) one.details = one.details.map(detail => ({ ...detail, box: inCell(k, detail?.box) }));
      if (Array.isArray(one.marks)) one.marks = one.marks.map(mark => ({ ...mark, box: inCell(k, mark?.box) }));
    }
    const box = raw => (Array.isArray(raw) && raw.length === 4 && raw.every(value => Number.isFinite(value) && value >= 0 && value <= 1) && raw[2] - raw[0] > 0.05 && raw[3] - raw[1] > 0.04 ? raw.map(value => Math.round(value * 1000) / 1000) : null);
    const faces = raw => (Array.isArray(raw) ? raw : []).slice(0, 6).map(face => ({ name: text(face?.name, 60), box: Array.isArray(face?.box) && face.box.length === 4 && face.box.every(value => Number.isFinite(value) && value >= 0 && value <= 1) && face.box[2] > face.box[0] && face.box[3] > face.box[1] ? face.box.map(value => Math.round(value * 1000) / 1000) : null })).filter(face => face.box);
    const details = raw => faces((Array.isArray(raw) ? raw : []).map(detail => ({ name: detail?.what, box: detail?.box }))).slice(0, 4).map(({ name, box: at }) => ({ what: name, box: at }));
    const people = (Array.isArray(reply.value?.people) ? reply.value.people : []).map(one => {
      const name = text(one?.name, 60);
      const k = CELLS.indexOf(describe.find(item => item.name.toLowerCase() === name.toLowerCase())?.cell);
      const raw = k >= 0 ? inCell(k, one?.box) : null;
      return { name, look: text(one?.look, 300), ...(Array.isArray(raw) && raw.every(v => Number.isFinite(v) && v >= 0 && v <= 1) ? { box: raw, k } : {}) };
    }).filter(one => one.name && one.look);
    return Object.assign(list.slice(0, count).map(one => ({ faces: faces(one?.faces), details: details(one?.details), ...(entries.length ? { marks: cleanMarks(one?.marks, entries) } : {}), fx: cleanFx({ ...(one || {}), kind: one?.effect }), water: box(one?.water), energy: ENERGIES.includes(String(one?.energy || '').toLowerCase()) ? String(one.energy).toLowerCase() : null })), { people });
  } catch (error) {
    traceNote('No effects', `The look at the picture sheet failed (${String(error.message || error).slice(0, 200)}); the pages show still pictures.`, null, 'paint');
    return null;
  }
}

// The novel's one paint a chapter: the pictured pages as a 2 x 2 grid on one 2K sheet, with the
// cast sheet and the previous chapter's grid as references, cut into four 16:9 pictures. A failed
// paint leaves the pages with their described pictures; the chapter is never held up.
async function paintNovel(story, chapter, fail, log) {
  const pictured = chapter.script.panels.map((panel, index) => (panel.picture ? index : -1)).filter(index => index >= 0).slice(0, 4);
  const previous = chapter.n > 1 ? loadChapter(SID(), chapter.n - 1) : null;
  const sheet = sheetReference(story);
  const before = previous?.grid ? artReference(previous.grid, 'the previous chapter\'s pictures') : [];
  const extras = Object.entries(keepPeople(story.extras, chapter.script.extras)).map(([name, look]) => ({ name, look }));
  const shown = extras.filter(extra => pictured.some(index => namedIn(chapter.script.panels[index].picture, extra.name))).map(extra => extra.name);
  // A portrait cut from someone's first drawing is the best reference (one small picture each);
  // people without one fall back to the whole sheet that first drew them.
  const portraitOf = name => { const key = Object.keys(story.portraits || {}).find(other => other.toLowerCase() === name.toLowerCase()); const one = key ? story.portraits[key] : null; return one && one.n !== chapter.n ? { name, ...one } : null; };
  const portraits = shown.map(portraitOf).filter(Boolean).slice(0, 4).flatMap(one => artReference(one, `${one.name} as first drawn`).map(image => ({ ...image, name: one.name })));
  const earlier = peopleReference(story, chapter, shown.filter(name => !portraits.some(one => one.name === name)), previous?.grid ? previous.n : null);
  // Shown here for the first time (or this is the chapter that first drew them, being repainted):
  // this picture becomes their canon, so the look at the sheet describes them as painted.
  const canon = new Set([...earlier.flatMap(one => one.who), ...portraits.map(one => one.name)]);
  const newcomers = shown.filter(name => !canon.has(name)).map(name => ({ name, cell: CELLS[pictured.findIndex(index => namedIn(chapter.script.panels[index].picture, name))] || CELLS[0] }));
  const prompt = gridPrompt({ look: story.look, cast: story.cast || [], extras, earlier, portraits: portraits.map(one => one.name), pictures: pictured.map(index => { const panel = chapter.script.panels[index]; const told = chapter.level && panel.stage ? stageBrief(chapter.level, panel.stage, { size: panel.shot?.size || 'wide', picture: panel.picture }).slice(1).map(line => line.replace(/^- /, '')).join(' ').slice(0, 500) : ''; return told ? `${panel.picture} Positions: ${told}` : panel.picture; }), sheet: sheet.length > 0, previous: before.length > 0 });
  if (earlier.length) traceNote('First drawings of people off the cast sheet', earlier.map(one => `${one.who.join(' and ')}: first drawn in chapter ${one.n} (${one.cell})${one.previous ? ', the previous chapter\'s sheet' : ''}`).join('; ') + '. Those pictures go to the painter so they look the same.', null, 'paint');
  pictured.forEach(index => panelStage(index, 'painting'));
  let art;
  try {
    art = await paint({ step: 'paint', prompt, references: [...sheet, ...before, ...earlier.filter(one => one.image).map(one => one.image), ...portraits.map(({ name, ...image }) => image)], aspectRatio: '16:9', resolution: '2K', tag: { grid: true, panels: pictured.map(index => index + 1), ...(earlier.length ? { people: earlier.flatMap(one => one.who) } : {}) } });
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    fail('paint', error);
    pictured.forEach(index => panelStage(index, 'done'));
    traceNote('No picture could be painted', `The chapter's picture sheet failed (${String(error.message || error).slice(0, 200)}); its pages show what each picture would show.`, null, 'paint');
    return;
  }
  const dir = join(storyDir(SID()), 'img');
  const base = `c${String(chapter.n).padStart(4, '0')}-grid-${randomBytes(3).toString('hex')}`;
  const file = `${base}.${art.ext}`;
  writeBytes(join(dir, file), art.bytes);
  const cells = cutGrid(art.bytes, { rows: 2, cols: 2, aspect: 16 / 9 }) || [];
  const images = chapter.script.panels.map(() => null);
  pictured.forEach((index, k) => {
    if (!cells[k]) return;
    images[index] = saveArt(chapter.n, index, { id: `${base}-p${index + 1}`, bytes: cells[k].bytes, ext: 'jpg', model: art.model, cost: k === 0 ? art.cost : 0 }, true);
  });
  markCall(art.span, { file, verdict: 'kept', why: `One sheet of ${pictured.length} pictures, cut apart for pages ${pictured.map(index => index + 1).join(', ')}.` });
  // One cheap look at the whole sheet picks each picture's moving effects (weather, embers, glare,
  // running water), so the pages keep the comic's immersion for about a third of a cent.
  const seen = await lookSheet(art, pictured.length, [...(story.cast || []), ...extras.filter(extra => shown.includes(extra.name))], { entries: chapter.script.index || [], pictured }, newcomers);
  if (newcomers.length) {
    // Whatever the first drawing made up is now the character: its description replaces the
    // words the page cut gave, and later chapters copy it (and get this sheet as a reference).
    const fresh = loadStory(SID());
    const looks = { ...(fresh.extras || {}) }, drawn = { ...(fresh.drawn || {}) }, portraits = { ...(fresh.portraits || {}) };
    for (const { name } of newcomers) {
      const got = seen?.people?.find(one => one.name.toLowerCase() === name.toLowerCase());
      const key = Object.keys(looks).find(other => other.toLowerCase() === name.toLowerCase()) || name;
      if (got?.look) looks[key] = got.look;
      drawn[key] = chapter.n;
      // Lorentz 2026-12-19: cut the character out of the picture that first drew them, so every
      // later picture is painted from that one portrait.
      const cut = got?.box && cells[got.k] ? cropBox(cells[got.k].bytes, got.box) : null;
      if (cut) { const file = `person-${slug(key).slice(0, 30)}-${randomBytes(3).toString('hex')}.jpg`; writeBytes(join(dir, file), cut.bytes); portraits[key] = { file, mediaType: 'image/jpeg', n: chapter.n }; }
    }
    saveStory({ ...fresh, extras: looks, drawn, portraits });
    traceNote('First drawings kept as canon', newcomers.map(({ name }) => `${name}: ${looks[Object.keys(looks).find(other => other.toLowerCase() === name.toLowerCase())] || '(no description came back)'}`).join(' | '), null, 'paint');
  }
  chapter.visions = chapter.script.panels.map((_, index) => ({ subjects: [], anatomy: [], skipped: true, ...(seen?.[pictured.indexOf(index)] || {}) }));
  chapter.grid = { file, mediaType: art.mediaType };
  chapter.images = images;
  saveChapter(SID(), chapter);
  pictured.forEach(index => panelStage(index, 'done'));
  log({ step: 'paint', ok: true, grid: true, cells: cells.length, cost: art.cost });
}

// After the director changed the art style there is no model sheet in that style yet: paint one
// (a single try) before the next picture, so the cast stays recognisable.
async function ensureSheet(owner, log) {
  let story = loadStory(SID());
  if (story.sheet || !story.sheetWanted || !story.cast?.length) return story;
  try {
    const sheet = await paint({ step: 'sheet', prompt: sheetPrompt(story), aspectRatio: '3:2' });
    fence(owner);
    const file = `sheet-${randomBytes(3).toString('hex')}.${sheet.ext}`;
    writeBytes(join(storyDir(SID()), 'img', file), sheet.bytes);
    markCall(sheet.span, { file, verdict: 'kept', why: 'The cast sheet: sent along with every panel so the heroes look the same.' });
    story = { ...loadStory(SID()), sheet: { file, mediaType: sheet.mediaType }, sheetWanted: false };
    saveStory(story);
    log({ step: 'sheet', ok: true });
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    log({ step: 'sheet', ok: false, error: String(error.message || error) });
  }
  return story;
}

// How often a panel may be painted again because the check found broken anatomy.
const MAX_REPAINTS = 2;
// A discarded picture keeps its smallest copy, so the cost page can show what was paid for and thrown away.
const dropArt = image => {
  for (const file of [image.file, ...(image.variants || []).slice(1).map(variant => variant.file)]) {
    try { rmSync(join(storyDir(SID()), 'img', file), { force: true }); } catch {}
  }
};

// Paints one panel, looks at it, and paints it again when the look finds an extra limb, a
// missing hand or bodies grown together. Every paint and every look is its own ledger line.
// Keeps the cleanest attempt. Returns { image, vision, paints } or null when painting failed.
async function paintChecked(story, chapter, index, first, fail, log, step = 'paint', wish = '') {
  let best = null, complaint = [], paints = 0;
  for (let round = 0; round <= MAX_REPAINTS; round += 1) {
    panelStage(index, round ? 'repainting' : 'painting');
    const art = await paintOne(story, chapter, index, first, fail, complaint, round ? 'repaint' : step, round, wish);
    if (!art) break;
    panelStage(index, 'checking');
    paints += 1;
    const image = saveArt(chapter.n, index, art, shapesOf(chapter.script)[index] === 'wide');
    const vision = await look(story, { ...chapter, images: chapter.script.panels.map((_, i) => (i === index ? image : null)) }, index, log, art.id);
    const flaws = vision.failed ? 0 : vision.anatomy.length;
    const thumb = image.variants?.[0]?.file || null;
    markCall(art.span, { file: thumb || image.file, ...(flaws ? { flaws: vision.anatomy.slice(0, 6) } : {}) });
    const spans = { [art.id]: art.span };
    if (best) spans[best.id] = best.span;
    const discard = (id, why) => { appendCostNote({ at: iso(), story: SID(), chapter: chapter.n, panel: index + 1, art: id, kept: false, why }); markCall(spans[id], { verdict: 'discarded', why: `Thrown away: ${why}.` }); };
    if (flaws) appendCostNote({ at: iso(), story: SID(), chapter: chapter.n, panel: index + 1, art: art.id, thumb, flaws: vision.anatomy.slice(0, 6) });
    else if (thumb) appendCostNote({ at: iso(), story: SID(), chapter: chapter.n, panel: index + 1, art: art.id, thumb });
    if (!best || flaws < best.flaws) { if (best) { dropArt(best.image); discard(best.id, 'a later attempt had fewer mistakes'); } best = { image, vision, flaws, id: art.id, span: art.span }; } else { dropArt(image); discard(art.id, 'an earlier attempt had fewer mistakes'); }
    if (!flaws) break;
    log({ step: 'anatomy', panel: index + 1, round: round + 1, problems: vision.anatomy });
    complaint = vision.anatomy;
  }
  panelStage(index, 'done');
  if (!best) return null;
  markCall(best.span, { verdict: 'kept', why: best.flaws ? `Kept although the check still found ${best.flaws} mistake(s): it was the cleanest of ${paints} attempts and ${MAX_REPAINTS + 1} is the limit.` : paints > 1 ? `Kept: the check found nothing wrong on attempt ${paints}.` : 'Kept: the check found nothing wrong.' });
  return { image: best.image, vision: { ...best.vision, paints }, paints };
}

// The lean pipeline's painter: one paint, one cheap look at the short must list, and on a miss
// one EDIT of that picture (the failed items only) while the chapter's edit budget lasts. The
// cleaner of the two is kept; on a tie the edit, because it fixed what was named.
async function paintLean(story, chapter, index, first, fail, log, budget) {
  panelStage(index, 'painting');
  const art = await paintOne(story, chapter, index, first, fail, [], 'paint', 0);
  if (!art) { panelStage(index, 'done'); return null; }
  const wide = shapesOf(chapter.script)[index] === 'wide';
  panelStage(index, 'checking');
  let image = saveArt(chapter.n, index, art, wide);
  const lookAt = (img, id) => look(story, { ...chapter, images: chapter.script.panels.map((_, i) => (i === index ? img : null)) }, index, log, id, { lean: true });
  let vision = await lookAt(image, art.id);
  let flaws = vision.failed ? 0 : vision.anatomy.length;
  let paints = 1;
  const thumbOf = img => img.variants?.[0]?.file || img.file;
  appendCostNote({ at: iso(), story: SID(), chapter: chapter.n, panel: index + 1, art: art.id, thumb: thumbOf(image), ...(flaws ? { flaws: vision.anatomy.slice(0, 6) } : {}) });
  markCall(art.span, { file: thumbOf(image), ...(flaws ? { flaws: vision.anatomy.slice(0, 6) } : {}) });
  let keptSpan = art.span;
  chapter.plates = { ...(chapter.plates || {}), ...(art.plate ? { [index]: art.plate.file } : {}) };
  if (flaws && budget.edits > 0) {
    budget.edits -= 1;
    panelStage(index, 'repainting');
    const sheet = sheetReference(story);
    const failed = artReference(image, 'the panel to edit');
    const set = art.plate ? [art.plate] : [];
    let edit = null;
    try {
      const id = artId(chapter.n, index);
      const made = await paint({ step: 'repaint', prompt: editPrompt(story, chapter.script.panels[index].picture, vision.anatomy, { sheet: sheet.length > 0, set: set.length > 0 }), references: [...failed, ...set, ...sheet], aspectRatio: wide ? '16:9' : '4:5', tag: { panel: index + 1, art: id, round: 2, edit: true, why: vision.anatomy.join(' ').slice(0, 300) } });
      edit = { ...made, id };
    } catch (error) { fail('paint', error); }
    if (edit) {
      paints += 1;
      panelStage(index, 'checking');
      const image2 = saveArt(chapter.n, index, edit, wide);
      const vision2 = await lookAt(image2, edit.id);
      const flaws2 = vision2.failed ? flaws : vision2.anatomy.length;
      appendCostNote({ at: iso(), story: SID(), chapter: chapter.n, panel: index + 1, art: edit.id, thumb: thumbOf(image2), ...(flaws2 ? { flaws: vision2.anatomy.slice(0, 6) } : {}) });
      markCall(edit.span, { file: thumbOf(image2), ...(flaws2 ? { flaws: vision2.anatomy.slice(0, 6) } : {}) });
      if (flaws2 <= flaws) {
        dropArt(image);
        appendCostNote({ at: iso(), story: SID(), chapter: chapter.n, panel: index + 1, art: art.id, kept: false, why: 'the edit fixed it' });
        markCall(art.span, { verdict: 'discarded', why: 'Thrown away: the edit of this picture was as clean or cleaner.' });
        image = image2; vision = vision2; flaws = flaws2; keptSpan = edit.span;
      } else {
        dropArt(image2);
        appendCostNote({ at: iso(), story: SID(), chapter: chapter.n, panel: index + 1, art: edit.id, kept: false, why: 'the edit made it worse' });
        markCall(edit.span, { verdict: 'discarded', why: 'Thrown away: the edit had more mistakes than the picture it edited.' });
      }
    }
  } else if (flaws) traceNote('No edit left', `Panel ${index + 1} still misses ${flaws} item(s), but the chapter's ${LEAN_EDITS} edits are used up, so it is kept as painted.`, { misses: vision.anatomy }, 'paint');
  markCall(keptSpan, { verdict: 'kept', why: flaws ? `Kept with ${flaws} miss(es) left: ${vision.anatomy.join(' ').slice(0, 300)}` : paints > 1 ? 'Kept: the edit fixed what the check found.' : 'Kept: the check found nothing wrong.' });
  panelStage(index, 'done');
  return { image, vision: { ...vision, paints }, paints };
}

// ---- v3, the studio pieces (server/studio.mjs) -----------------------------------------------

// The set of one area seen from one camera side: painted once, empty, from the floor plan, and kept
// on the story. A lasting change to the area (a spill, a wall of slush) makes a new plate, made by
// EDITING the old one so the place keeps its look. Null when it cannot be painted.
const plateJobs = new Map();
const plateRef = item => { try { return { bytes: readFileSync(join(storyDir(SID()), 'img', item.file)), mediaType: item.mediaType, file: item.file, what: `the set: ${item.name}` }; } catch { return null; } };
// Checks a painted set against its plan (the story's vision model, one call). Returns the
// statements that failed, [] when it matches, or null when the check itself failed (the set is kept).
async function checkPlate(level, area, side, plan, art, name) {
  const items = plateChecks(level, area, side);
  try {
    const reply = await chatJson({ step: 'look', ...plateCheckPrompt(items), images: [plan, { bytes: art.bytes, mediaType: art.mediaType, what: `the set: ${name}` }], temperature: 0, maxTokens: 2000, reasoning: 'low', tag: { plate: true, check: true } });
    const results = cleanPlateCheck(reply.value, items);
    const misses = results.filter(one => !one.shown).map(one => `${one.item}${one.why ? ` (the set shows: ${one.why})` : ''}`);
    markCall(reply.span, misses.length ? { verdict: 'flawed', why: `The set of ${name} does not match its plan: ${misses.join('; ').slice(0, 600)}`, flaws: misses.slice(0, 6) } : { verdict: 'clean', why: `The set of ${name} matches its plan on all ${items.length} points.` });
    return misses;
  } catch (error) {
    traceNote('Set not checked', `The check of the set of ${name} against its plan failed (${String(error.message || error).slice(0, 200)}); the set is used unchecked.`, null, 'paint');
    return null;
  }
}
async function plateFor(story, level, stage) {
  const side = plateSide(level, stage);
  if (!side) return null;
  const area = stage.camera.area, key = plateKey(level, area, side), base = plateBase(level, area, side);
  const plates = loadStory(SID())?.plates || {};
  if (plates[key]) return plateRef(plates[key]);
  const job = `${SID()}|${key}`;
  if (!plateJobs.has(job)) {
    plateJobs.set(job, (async () => {
      try {
        const areaName = level.areas.find(one => one.id === area)?.name || area;
        const name = `${areaName} (${level.name}), looking ${{ n: 'north', s: 'south', e: 'east', w: 'west' }[side]}`;
        const older = Object.entries(plates).filter(([k]) => k.startsWith(`${base}:`)).map(([, item]) => item).sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
        const old = older ? plateRef(older) : null;
        let art;
        if (old) art = await paint({ step: 'plate', prompt: platePrompt(story, level, area, side, { edit: true }), references: [old], aspectRatio: '16:9', tag: { plate: key, edit: true } });
        else {
          let plan = null;
          try { plan = { bytes: planPicture(level, plateStage(area, side), { camera: true }), mediaType: 'image/jpeg', file: null, what: 'the floor plan of this place' }; } catch {}
          const prompt = platePrompt(story, level, area, side, { planAt: plan ? 1 : 0 });
          art = await paint({ step: 'plate', prompt, references: plan ? [plan] : [], aspectRatio: '16:9', tag: { plate: key } });
          // A set is only used if it matches its plan: checked once, painted again once with what
          // was wrong, and dropped (the panel goes on with the plan alone) if it is still wrong.
          if (plan) {
            let misses = await checkPlate(level, area, side, plan, art, name);
            if (misses?.length) {
              art = await paint({ step: 'plate', prompt: `${prompt}\nAn earlier try was thrown away because the set did not match the plan: ${misses.join('; ')}. Get these right.`, references: [plan], aspectRatio: '16:9', tag: { plate: key, retry: true } });
              misses = await checkPlate(level, area, side, plan, art, name);
              if (misses?.length) {
                traceNote('Set dropped', `The set of ${name} still did not match its floor plan after a second try, so panels there are painted from the plan alone.`, { misses }, 'paint');
                return null;
              }
            }
          }
        }
        const file = `plate-${slug(level.id).slice(0, 20)}-${slug(area).slice(0, 20)}-${side}-${randomBytes(3).toString('hex')}.${art.ext}`;
        writeBytes(join(storyDir(SID()), 'img', file), art.bytes);
        markCall(art.span, { file, verdict: 'kept', why: `The set of ${name}${old ? ', updated with the lasting changes to it' : ''}: every later panel there is painted against this picture.` });
        const fresh = loadStory(SID());
        const all = { ...(fresh.plates || {}), [key]: { file, mediaType: art.mediaType, name, level: level.id, area, side, at: iso() } };
        saveStory({ ...fresh, plates: Object.fromEntries(Object.entries(all).slice(-PLATES_KEPT)) });
        return { bytes: art.bytes, mediaType: art.mediaType, file, what: `the set: ${name}` };
      } catch (error) {
        traceNote('No set picture', `The set of this place could not be painted (${String(error.message || error).slice(0, 200)}), so the panel is painted from the plan alone.`, null, 'paint');
        return null;
      } finally { plateJobs.delete(job); }
    })());
  }
  return plateJobs.get(job);
}

// After the editor: the lead sheet (who the caption names is in the picture) in code, then the
// script supervisor (one cheap call) keeps the continuity ledger and says per panel what is still true.
async function studioWrite(story, chapter, script, level) {
  const notes = castLock(script, story.cast, level);
  if (notes.length) traceNote('Lead sheet: who the caption names is in the picture', 'Whoever a caption names and the camera can see must be in the picture; each becomes a check item.', { notes }, 'write');
  const ledgerBefore = chapter.ledgerBefore !== undefined ? chapter.ledgerBefore : story.ledger || [];
  chapter.ledgerBefore = ledgerBefore;
  const state = story.state ? [story.state.place, story.state.supplies, story.state.forces, ...(story.state.people || []).map(one => `${one.name}: ${one.condition}`)].filter(Boolean).join(' / ') : '';
  const asked = keeperPrompt({ ledger: ledgerBefore, state, marks: (story.marks || []).slice(-12).map(mark => mark.text), facts: (story.facts || []).slice(-12), script, n: chapter.n });
  try {
    const reply = await chatJson({ step: 'keep', ...asked, temperature: 0, maxTokens: 3000, model: modelOf('plan').from === 'story' ? modelOf('plan').id : CHEAP_MODEL });
    const kept = cleanKeeper(reply.value, script.panels, chapter.n, ledgerBefore);
    script.panels.forEach((panel, index) => { panel.continuity = kept.perPanel[index]; });
    script.ledger = kept.ledger.length ? kept.ledger : ledgerBefore;
    markCall(reply.span, { verdict: 'accepted', why: `The ledger holds ${script.ledger.length} lasting fact(s); ${kept.perPanel.flat().length} go to the painter and the check as "still true".` });
    traceNote('Continuity ledger', 'Lasting, visible facts the pictures must keep, and which of them each panel shows.', { panels: kept.perPanel.map((items, index) => ({ panel: index + 1, stillTrue: items })), ledger: script.ledger }, 'write');
    return reply.cost;
  } catch (error) {
    script.ledger = ledgerBefore;
    traceNote('Continuity ledger skipped', `The script supervisor did not answer (${String(error.message || error).slice(0, 200)}); the ledger stays as it was.`, null, 'write');
    return 0;
  }
}

// The chief check: every panel of the chapter at once, with the sets, for breaks between pictures.
// A break is fixed by an edit of that panel (the chapter's edit budget), kept unless its own check
// got worse.
async function chiefCheck(story, chapter, images, visions, budget, log, fail) {
  const plateFiles = [...new Set(Object.values(chapter.plates || {}))].slice(0, 3);
  const known = Object.values(loadStory(SID())?.plates || {});
  const plates = plateFiles.map(file => known.find(item => item.file === file)).filter(Boolean);
  const placeOf = index => known.find(item => item.file === chapter.plates?.[index])?.name || '';
  const pictures = [...plates.flatMap(item => artReference({ file: item.file }, `the set of ${item.name}`)), ...images.flatMap((image, index) => artReference(image.variants?.find(variant => variant.w >= 800) || image, `panel ${index + 1}`))];
  if (pictures.length !== plates.length + images.length) return;
  const script = { ...chapter.script, panels: chapter.script.panels.map((panel, index) => ({ ...panel, place: placeOf(index) })) };
  let breaks;
  try {
    const asked = chiefPrompt({ script, plates: plates.map(item => ({ what: item.name })), ledger: chapter.script.ledger || [] });
    const reply = await chatJson({ step: 'look', ...asked, images: pictures, temperature: 0, maxTokens: 4000, reasoning: 'low', tag: { chief: true } });
    breaks = cleanChief(reply.value, images.length);
    const found = breaks.flatMap((items, index) => items.map(item => `panel ${index + 1}: ${item}`));
    markCall(reply.span, found.length ? { verdict: 'flawed', why: `Breaks between pictures: ${found.join('; ').slice(0, 600)}`, flaws: found.slice(0, 6) } : { verdict: 'clean', why: 'No break between the pictures of this chapter.' });
  } catch (error) { fail('look', error); return; }
  for (const [index, items] of breaks.entries()) {
    if (!items.length) continue;
    if (budget.edits <= 0) { traceNote('No edit left', `The chief check found a break in panel ${index + 1}, but the chapter's edits are used up.`, { breaks: items }, 'paint'); continue; }
    budget.edits -= 1;
    const wide = shapesOf(chapter.script)[index] === 'wide';
    const set = plates.find(item => item.file === chapter.plates?.[index]);
    const setRef = set ? artReference({ file: set.file }, 'the set of this place') : [];
    const sheet = sheetReference(story);
    let edit = null;
    const id = artId(chapter.n, index);
    try {
      const made = await paint({ step: 'repaint', prompt: editPrompt(story, chapter.script.panels[index].picture, items, { sheet: sheet.length > 0, set: setRef.length > 0 }), references: [...artReference(images[index], 'the panel to edit'), ...setRef, ...sheet], aspectRatio: wide ? '16:9' : '4:5', tag: { panel: index + 1, art: id, edit: true, chief: true, why: items.join(' ').slice(0, 300) } });
      edit = { ...made, id };
    } catch (error) { fail('paint', error); continue; }
    const image2 = saveArt(chapter.n, index, edit, wide);
    const vision2 = await look(story, { ...chapter, images: chapter.script.panels.map((_, i) => (i === index ? image2 : null)) }, index, log, id, { lean: true });
    const before = visions[index]?.failed ? 0 : visions[index]?.anatomy?.length || 0;
    const after = vision2.failed ? before : vision2.anatomy.length;
    const thumb = image2.variants?.[0]?.file || image2.file;
    if (after <= before) {
      dropArt(images[index]);
      images[index] = image2;
      visions[index] = { ...vision2, paints: (visions[index]?.paints || 1) + 1 };
      markCall(edit.span, { file: thumb, verdict: 'kept', why: `Kept: the edit for the chief check (${items.join('; ').slice(0, 300)}) and its own check is no worse.` });
    } else {
      dropArt(image2);
      markCall(edit.span, { file: thumb, verdict: 'discarded', why: `Thrown away: the edit broke ${after - before} more item(s) of the panel's own check.`, flaws: vision2.anatomy.slice(0, 6) });
    }
  }
}

// A creature, machine or person who keeps coming back gets a model sheet of its own, painted
// once beside a grown person for scale, and every later picture that names it is painted from
// that sheet. This is what keeps the hunter the same size from one picture to the next.
const modelKey = name => String(name).toLowerCase().replace(/^(the|a|an)\s+/, '').trim();
const modelJobs = new Map();
function modelPrompt(story, extra) {
  return [
    `Model sheet of one figure for a comic. Art style: ${story.look}`,
    `${extra.name}: ${extra.look}`,
    'Show it once, whole body, in a neutral standing pose seen from the front and slightly to the side, on a plain light background, evenly lit.',
    'Beside it, on the same ground line, stands a plain flat grey silhouette of a grown person 1.8 metres tall, so its size against people is unmistakable. Draw its size exactly as described.',
    'No text, no labels, no lettering, no speech bubbles, no borders.',
  ].join('\n');
}
async function modelFor(story, extra, log = () => {}) {
  const key = modelKey(extra.name);
  const known = loadStory(SID())?.models?.[key];
  if (known) { try { return { name: extra.name, ref: { bytes: readFileSync(join(storyDir(SID()), 'img', known.file)), mediaType: known.mediaType, file: known.file, what: `figure sheet: ${extra.name}` } }; } catch { return null; } }
  if (!modelJobs.has(key)) {
    modelJobs.set(key, (async () => {
      try {
        const art = await paint({ step: 'model', prompt: modelPrompt(story, extra), aspectRatio: '3:2' });
        const file = `model-${randomBytes(3).toString('hex')}.${art.ext}`;
        writeBytes(join(storyDir(SID()), 'img', file), art.bytes);
        markCall(art.span, { file, verdict: 'kept', why: `The figure sheet for ${extra.name}: every later picture that names it is painted from this.` });
        const fresh = loadStory(SID());
        saveStory({ ...fresh, models: { ...(fresh.models || {}), [key]: { name: extra.name, look: extra.look, file, mediaType: art.mediaType } } });
        log({ step: 'model', ok: true, name: extra.name });
        return { name: extra.name, ref: { bytes: art.bytes, mediaType: art.mediaType, file, what: `figure sheet: ${extra.name}` } };
      } catch (error) { log({ step: 'model', ok: false, name: extra.name, error: String(error.message || error) }); return null; }
      finally { modelJobs.delete(key); }
    })());
  }
  return modelJobs.get(key);
}

// The plan picture of one panel, saved beside the art so the run's record can show it. Null when
// it cannot be drawn: the panel is then painted from the words alone.
function planReference(chapter, index) {
  try {
    const bytes = planPicture(chapter.level, chapter.script.panels[index].stage, { camera: planCamera(loadStory(SID())) });
    const file = `plan-c${String(chapter.n).padStart(4, '0')}-p${index + 1}-${randomBytes(3).toString('hex')}.jpg`;
    writeBytes(join(storyDir(SID()), 'img', file), bytes);
    return { bytes, mediaType: 'image/jpeg', file, what: 'the floor plan of this panel' };
  } catch (error) { console.error('plan picture failed', error); return null; }
}
// The painter places things from the top-down plan alone. A 3D layout sketch from the camera was
// tried twice and removed (2026-12-11: plan, sketch and painting disagreed; 2026-12-12: the
// low-poly render per panel scored no better than the set alone on the benchmark).
// For the desk: a plan as the painter gets it, for one panel of a chapter or for a level alone.
export function planImage({ chapter: n, panel, level: id }) {
  const story = loadStory(SID());
  if (n != null) {
    const chapter = loadChapter(SID(), Number(n));
    const stage = chapter?.script?.panels?.[Number(panel)]?.stage;
    return chapter?.level ? planPicture(chapter.level, stage || null, { camera: planCamera(story) }) : null;
  }
  const level = story?.levels?.[slug(id)];
  if (!level) return null;
  return planPicture(level, story.scene?.level === level.id ? { camera: null, who: story.scene.who } : null);
}

// One panel's picture: with references first, then a plainer prompt without them. Null if both fail.
const HARMLESS = 'This is a light-hearted, harmless comic moment for all ages: nobody is hurt, in danger or distressed beyond comic exaggeration.';
async function paintOne(story, chapter, index, first, fail, complaint = [], step = 'paint', round = 0, wish = '', options = {}) {
  const wide = shapesOf(chapter.script)[index] === 'wide';
  // A painter that takes no reference images is not sent any, and is not told about them.
  const can = await painterAbilities();
  const room = can ? can.references : 16;
  const sheet = room > 0 ? sheetReference(story) : [];
  const panel = chapter.script.panels[index];
  const picture = panel.picture;
  const shot = cleanShot(panel.shot, index);
  // A close-up or a detail has next to no background to keep consistent, and the image model
  // tends to copy a reference's composition, so those are painted from the cast sheet alone.
  const scene = room > sheet.length && index > 0 && first && shot.size !== 'close' && shot.size !== 'detail' ? artReference(first) : [];
  const lettered = Boolean(panel.caption || panel.lines?.length);
  const staging = stageBrief(chapter.level, panel.stage, { size: shot.size, picture });
  const extras = [...Object.entries(story.extras || {}).map(([name, look]) => ({ name, look })), ...(chapter.script.extras || [])];
  // Whoever has been met before, or is marked as coming back, is painted from their own model sheet.
  const lastWord = name => modelKey(name).split(/\s+/).at(-1);
  const returning = [...new Map((chapter.script.extras || []).concat(extras).filter(extra => picture.toLowerCase().includes(lastWord(extra.name)) && (extra.returns || story.extras?.[extra.name] || loadStory(SID())?.models?.[modelKey(extra.name)])).map(extra => [modelKey(extra.name), extra])).values()].slice(0, Math.max(0, Math.min(2, room - sheet.length - scene.length)));
  const models = (await Promise.all(returning.map(extra => modelFor(story, extra)))).filter(Boolean);
  // The floor plan of this panel (camera and everyone marked), as the last reference picture,
  // with an index in words saying what each tag on it is and how to read it.
  // A close-up or a detail shows next to nothing of the place, so it gets the words only.
  const nearShot = shot.size === 'close' || shot.size === 'detail';
  const free = room - sheet.length - models.length;
  const plan = staging.length && !nearShot && free > 0 ? planReference(chapter, index) : null;
  // v3: the set of this place, painted once and reused, after the plan.
  const set = plan && pipelineOf(story) === 'v3' && free > 1 ? await plateFor(story, chapter.level, panel.stage) : null;
  const id = artId(chapter.n, index);
  const tag = { panel: index + 1, art: id, round: round + 1, ...(complaint.length ? { why: complaint.join(' ').slice(0, 300) } : {}), ...(options.model ? { model: options.model } : {}), ...(options.trial ? { trial: true } : {}) };
  const guides = plan ? [plan] : [];
  const sets = set ? [set] : [];
  const at = sheet.length + models.length + 1;
  const guideLines = [
    ...(plan ? (planCamera(story) ? planKey(chapter.level, panel.stage, at) : planIndex(chapter.level, panel.stage, at, { camera: false })) : []),
  ];
  const lean = (note = '') => paint({ step, model: options.model, tag: { ...tag, refs: sheet.length + models.length + guides.length + sets.length, lean: true, guide: [plan ? 'plan' : '', sets.length ? 'set' : ''].filter(Boolean).join('+'), ...(note ? { softened: true } : {}) }, prompt: leanPrompt(story, picture, { wide, sheet: sheet.length > 0, complaint, shot, lettered, extras, wish: [wish, note].filter(Boolean).join(' '), must: panel.must || [], plan: guideLines, models: models.map((model, i) => ({ name: model.name, at: sheet.length + i + 1 })), setAt: sets.length ? at + guides.length : 0, still: panel.continuity || [] }), references: [...sheet, ...models.map(model => model.ref), ...guides, ...sets], aspectRatio: wide ? '16:9' : '4:5' });
  let refused = false;
  const tries = [
    // With a plan: the lean brief, and no earlier panel as a reference (its layout competed with the plan's).
    () => (guides.length
      ? lean().catch(error => { refused = /moderation|blocked|safety|refus/i.test(String(error?.message || error)); throw error; })
      : paint({ step, model: options.model, tag: { ...tag, refs: sheet.length + scene.length + models.length }, prompt: panelPrompt(story, picture, { wide, sheet: sheet.length > 0, scene: scene.length > 0, complaint, shot, lettered, extras, wish, must: panel.must || [], staging, models: models.map((model, i) => ({ name: model.name, at: sheet.length + scene.length + i + 1 })) }), references: [...sheet, ...scene, ...models.map(model => model.ref)], aspectRatio: wide ? '16:9' : '4:5' })),
    // Refused by the painter's moderation: the same brief and references once more, with the moment
    // said to be harmless, before falling back to words alone (chapter 4 panel 1 lost its plan, sheet
    // and references to that fallback).
    ...(guides.length ? [() => (refused ? lean(HARMLESS) : Promise.reject(new Error('skipped: not a moderation refusal')))] : []),
    () => paint({ step, model: options.model, tag: { ...tag, refs: 0, plain: true }, prompt: panelPrompt(story, picture, { wide, simple: true, complaint, shot, lettered, extras, wish, staging, must: panel.must || [] }), aspectRatio: wide ? '16:9' : '4:5' }),
  ];
  for (const attempt of tries) {
    try { return { ...(await attempt()), id, guides: guides.map(ref => ref.file), plate: set }; } catch (error) { if (!/^skipped:/.test(String(error?.message))) fail('paint', error); }
  }
  return null;
}

// ---- looking at the art and placing the lettering -----------------------------------------

const lookAll = (story, chapter, log) => Promise.all(chapter.script.panels.map((_, index) => look(story, chapter, index, log)));

// What the picture check verifies: the writer's must-show list, plus the layout worked out from
// the plan (who is nearer, who is on which side), so a picture with the camera moved is repainted.
function checksOf(chapter, index, lean = false) {
  const panel = chapter.script.panels[index];
  // Lean: the short must list only. The layout lines read from the plan failed panels on which
  // corner someone leaned on; placement is the plan's job, not the repaint's.
  if (lean) return panel.cast || panel.continuity ? studioChecks(panel) : (panel.must || []).slice(0, 3);
  return [...(panel.must || []), ...(chapter.level && panel.stage ? layoutChecks(chapter.level, panel.stage, { size: cleanShot(panel.shot, index).size, picture: panel.picture }) : [])].slice(0, 7);
}

// One vision call per picture, for two things: where the faces and subjects are (so the page
// can put bubbles and captions beside them and aim each tail at its speaker), and whether the
// painter got the bodies right (so a three-armed hero is painted again).
async function look(story, chapter, index, log, art = null, { lean = false } = {}) {
  const image = chapter.images?.[index];
  if (!image) return { subjects: [], anatomy: [], failed: true };
  try {
    const reply = await chatJson({
      // Lean: a cheap vision model unless the desk chose one, no reasoning, and only the must list.
      step: 'look', temperature: 0, maxTokens: 4000, ...(lean ? { model: modelOf('vision').from === 'story' ? modelOf('vision').id : CHEAP_MODEL } : { reasoning: 'low' }), tag: { panel: index + 1, ...(art ? { art } : {}), ...(lean ? { lean: true } : {}) },
      // A mid-size copy is plenty and costs fewer tokens than the original.
      image: artReference(image.variants?.find(variant => variant.w >= 800) || image.variants?.at(-1) || image, `panel ${index + 1} as painted`)[0],
      system: [
        'You inspect one comic illustration. Lettering will be placed on it, and it must be free of anatomy mistakes.',
        'Reply with one JSON object only:',
        '{ "subjects": [ { "name": "who or what", "kind": "face" | "figure" | "object", "box": [x0, y0, x1, y1] } ],',
        '  "people": [ { "name": "who", "arms": number, "hands": number, "legs": number, "heads": number } ],',
        '  "problems": [ "short description of each anatomy mistake" ],',
        '  "mixups": [ "short description of each casting mistake" ],',
        '  "checks": [ { "item": "the statement, as given", "shown": true or false, "why": "what you actually see, under 20 words" } ],',
        '  "energy": "calm | tense | frantic",',
        '  "effect": { "kind": "none | rain | snow | sand | fog | dust | ash | frost | wet | dark | sparks | embers | fireflies | glare | flicker | shake | flash", "at": [x, y], "wind": "left | right | still", "color": "#rrggbb, only for sparks, embers or fireflies not of the usual fiery orange", "to": [x, y] },',
        '  "ground": [ [x0, y0, x1, y1] ],',
        '  "ledges": [ { "what": "top of the crate", "line": [x0, y0, x1, y1], "depth": "near | mid | far" } ] }',
        'Coordinates are fractions of the image from 0 to 1: x0,y0 is the top-left corner of the box, x1,y1 the bottom-right; x runs left to right, y top to bottom.',
        '"subjects": every visible face (kind "face", a tight box around the head), every main character\'s whole body (kind "figure") and the few objects the scene is about (kind "object"). At most 10 entries. Do not list sky, water or background.',
        '"people": for every person in the foreground, trace each limb from the shoulder or hip and count what is actually drawn as belonging to that person: arms, hands, legs and heads you can see. Limbs hidden behind something are simply not counted. Count carefully: a hand resting on a ledge, rope or shoulder belongs to somebody.',
        '"problems": list only clear painting mistakes a reader would notice: a person with more than two arms, hands or legs; a hand with six or more fingers or a mangled hand in plain view; a limb that belongs to nobody or bends impossibly; two bodies fused together; a duplicated face or character. Each entry names the person and the mistake in under 20 words. An empty list when the anatomy is fine. Do not report style, costume, props (a wooden hand is intended) or things merely out of frame.',
        '"mixups": compare the picture with its description and the character looks, person by person. List only clear mistakes that would confuse a reader about who is who: a named person who is missing; the same character drawn twice; a person wearing another character\'s signature clothes or hair; two different people who look alike; a creature, machine or person drawn plainly bigger or smaller against the people than its description says; the action done by the wrong person (for example the weapon is in the wrong hands, or it points at the wrong person). Each entry under 25 words, naming the people. An empty list when everyone is who and where the description says.',
        '"checks": the user message may list statements the picture must plainly show. For each, look only at the picture and say whether a reader would see it at a glance. Be strict and literal: "buried to the shins" is false if the boots stand on top of the snow; "not visible, shut inside the hatch" is false if that thing can be seen anywhere; "tense, looking back" is false for a relaxed face; tracks that lead from the wrong side are false. Every part of a statement must hold, or it is false. An end state (blocked, buried, walled in, trapped, stuck, shut, broken) is false unless the picture shows it done: a wave flying toward a doorway does not block it, and an open way out that a person could walk through means nobody is walled in. An empty list when no statements are given.',
        '"energy": how the moment in this picture feels, judged from faces, bodies and what is happening, so the page can move the picture to match: calm (rest, talk, routine work), tense (worry, waiting, threat nearby, pain) or frantic (people in immediate danger, fleeing, fighting, things breaking right now).',
        '"effect": the page can lay ONE subtle moving effect over this picture. There are two sorts. Atmosphere (rain, snow, sand, fog, dust, ash, frost, wet, dark, embers, fireflies, glare, flicker) is gentle and welcome: pick it whenever the picture shows that kind of air, even faintly or in the background, such as falling or blown snow and frost in a freezing place, drifting mist or cold breath, motes in a lamp beam, a lamp that lights the scene. Impact (sparks, shake, flash) is reserved for the rare picture that shows that very thing happening, and when it does, it wins over the weather: answer sparks for a picture with sparks flying in falling snow, because the page keeps the weather of the place falling under it anyway. Answer "none" only when the air in the picture is clear and still. The kinds: rain or snow that is falling in the picture; sand for a sand storm or dust storm, sand driven sideways by the wind (it heaps up against things); fog for mist, steam, smoke or visible cold breath; dust for motes or drifting grit in a beam of light; ash for flakes of ash falling after a fire; frost for a freezing place with no snow in the air (ice creeps in from the edges of the picture); wet for heat, thaw, steam or sweat (beads of water gather and run down the picture); dark for a figure or thing that lurks half hidden in darkness (shadow gathers over it and shifts; "at" is that figure), or for a pitch-dark place with nothing lit; fireflies for fireflies or small drifting lights in the dark; sparks for welding, grinding or a short circuit, and also for crackling magic: sparks or a sparkling burst from a spell, a wand, the sneeze or touch of a creature (sparks always need "at", exactly on the spot they come from, such as the tip of a hat or a mouth, never the middle of the picture by default; give their "color" as painted, e.g. "#b060ff" for purple, and "to", the point the burst flies toward when it sprays one way, e.g. out of a mouth); embers for a fire; glare for the sun or one strong lamp shining toward the viewer; flicker for a failing or swinging lamp, a screen or firelight that lights the scene unevenly; shake for one hard impact, blast or collapse in progress; flash for lightning or an explosion. "at" is the point the effect comes from (the weld, the sun, the lamp, the fire, the impact, the thing the dark hides) and is left out for weather that fills the picture. "ground": up to 3 boxes, as fractions of the picture like the subject boxes, over the floor or ground that can be seen in the picture and the flat tops of big things (a deck, a street, a table, a roof), where falling snow, ash or rain would come to rest; each box starts where that surface begins and runs down to where it ends; an empty list when no such surface shows. "ledges": up to 8 straight lines along the upper edges of solid, still things in the picture on which falling snow would pile up: the top of a crate, a sill, a railing, a pipe, a beam, a step, a rock, the top of a wall, a table. Each "line" runs from its left end [x0, y0] to its right end [x1, y1] as fractions of the picture, exactly along that upper edge as drawn, and may slope a little; a long or bent edge is given as two lines. "depth" says how far that thing is from the viewer. Never a line on a person, an animal, clothing, anything held or moving, a light, the lettering or the frame of the picture, and none on the floor itself (that is "ground"). An empty list when nothing in the picture would hold snow. "wind" is the way rain, snow, fog or dust is blown across the picture, "still" when it falls straight.',
      ].join('\n'),
      user: `The characters who may appear: ${story.cast.map(c => `${c.name} (${c.look})`).join('; ')}. Use their names where you recognise them.${(() => { const others = [...new Map([...Object.entries(story.extras || {}).map(([name, look]) => ({ name, look })), ...(chapter.script.extras || [])].map(extra => [extra.name, extra])).values()].filter(extra => chapter.script.panels[index].picture.toLowerCase().includes(modelKey(extra.name).split(/\s+/).at(-1))); return others.length ? `\nOthers who appear: ${others.map(extra => `${extra.name} (${extra.look})`).join('; ')}.` : ''; })()}\nThe picture was described as: ${chapter.script.panels[index].picture}${checksOf(chapter, index, lean).length ? `\nIt MUST plainly show (check each): ${checksOf(chapter, index, lean).map((item, at) => `\n${at + 1}. ${item}`).join('')}` : ''}`,
    });
    const subjects = cleanSubjects(reply.value?.subjects);
    const anatomy = [...cleanAnatomy(reply.value), ...cleanChecks(reply.value?.checks)].slice(0, 8);
    markCall(reply.span, anatomy.length ? { verdict: 'flawed', why: `The code read ${anatomy.length} mistake(s) from this check: ${anatomy.join(' ')}`, flaws: anatomy } : { verdict: 'clean', why: `No mistakes. ${subjects.length} faces and subjects were located for the lettering.` });
    log({ step: 'look', panel: index + 1, ok: true, subjects: subjects.length, anatomy: anatomy.length });
    return { subjects, anatomy, fx: cleanFx(reply.value?.effect), ground: cleanGround(reply.value?.ground), ledges: cleanLedges(reply.value?.ledges), energy: ENERGIES.includes(String(reply.value?.energy || '').toLowerCase()) ? String(reply.value.energy).toLowerCase() : null, model: reply.model };
  } catch (error) {
    log({ step: 'look', panel: index + 1, ok: false, error: String(error.message || error) });
    return { subjects: [], anatomy: [], failed: true, error: String(error.message || error).slice(0, 300) };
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

// The anatomy verdict: what the model listed, plus what its own limb counts give away.
// What the picture was meant to show and does not: each a reason to paint it again.
export function cleanChecks(raw) {
  return (Array.isArray(raw) ? raw : []).filter(item => item && item.shown === false && text(item.item, 160)).slice(0, 5).map(item => `Not shown: ${text(item.item, 160)}${text(item.why, 140) ? ` (the picture shows: ${text(item.why, 140)})` : ''}`);
}
export function cleanAnatomy(raw) {
  const problems = (Array.isArray(raw?.problems) ? raw.problems : []).map(problem => text(problem, 160)).filter(Boolean);
  for (const person of Array.isArray(raw?.people) ? raw.people.slice(0, 8) : []) {
    const name = text(person?.name, 60) || 'A figure';
    for (const [part, most] of [['arms', 2], ['hands', 2], ['legs', 2], ['heads', 1]]) {
      const count = Number(person?.[part]);
      if (Number.isFinite(count) && count > most && !problems.some(problem => problem.toLowerCase().includes(name.toLowerCase()) && problem.toLowerCase().includes(part.slice(0, -1)))) {
        problems.push(`${name} is drawn with ${count} ${part}`);
      }
    }
  }
  for (const mixup of Array.isArray(raw?.mixups) ? raw.mixups : []) { const words = text(mixup, 200); if (words) problems.push(`Who is who: ${words}`); }
  return problems.slice(0, 6);
}

// ---- prompts and validators --------------------------------------------------------------

const castLines = story => story.cast.map(c => `- ${c.name} (${c.role}): ${c.look}. ${c.nature}${c.sheet ? `\n  Sheet: ${sheetLine(c.sheet)}` : ''}`).join('\n');

function sheetPrompt(story) {
  return [
    `Character model sheet for a comic. Art style: ${story.look}`,
    'Show each character once, full body, standing side by side on a plain light background, evenly lit, facing the viewer:',
    ...story.cast.map((c, index) => `${index + 1}. ${c.look}`),
    'No text, no labels, no lettering, no speech bubbles, no borders.',
  ].join('\n');
}

// The camera for one panel. The narrator plans it (script.panels[].shot); pictures written
// before that existed get a plain default by position.
const SHOT_SIZES = {
  wide: 'Wide shot: the place and where everyone stands in it; the figures are small to medium in the frame',
  full: 'Full shot: the figures head to toe, with a little of the place around them',
  medium: 'Medium shot: from the waist up, the background softer but still readable, its doors where the staging puts them',
  close: 'Close-up: one face (or two close together) fills most of the frame; almost no background',
  detail: 'Detail shot: one object or a pair of hands fills the frame; no faces needed, almost no background',
  'over-shoulder': 'Over-the-shoulder shot: from behind one character, looking at what or whom they face',
};
const SHOT_ANGLES = {
  eye: 'Camera at eye level', low: 'Camera low, looking up', high: 'Camera high, looking down',
  top: 'Camera straight overhead, looking down', side: 'Camera side-on, in profile', behind: 'Camera behind the characters',
};
// Motion the page lays over a finished picture (CSS only; the painter never hears of it).
// This is the page's effects library; the picture check picks from it by looking at the painting.
export const EFFECTS = ['none', 'rain', 'snow', 'sand', 'fog', 'dust', 'ash', 'frost', 'wet', 'dark', 'sparks', 'embers', 'fireflies', 'glare', 'flicker', 'shake', 'flash'];
// One effect on one picture: what, where its source sits (fractions of the picture) and which way the air moves.
// How restless a panel's motion is. The picture check says it; older panels are read from the narrator's mood words.
export const ENERGIES = ['calm', 'tense', 'frantic'];
export function energyOf(raw, mood = '') {
  const said = String(raw || '').toLowerCase().trim();
  if (ENERGIES.includes(said)) return said;
  const words = String(mood || '').toLowerCase();
  if (/frantic|panic|chase|alarm|violent|hectic|desperate|explo|urgent|chaos|terror|frenz|scrambl/.test(words)) return 'frantic';
  if (/tense|uneasy|dread|fear|wary|anxious|grim|strain|worr|threat|danger|nervous|ominous|menac|stress|pain/.test(words)) return 'tense';
  return 'calm';
}
export function cleanFx(raw) {
  const kind = String((typeof raw === 'string' ? raw : raw?.kind) || '').toLowerCase().trim();
  if (!EFFECTS.includes(kind) || kind === 'none') return null;
  const at = Array.isArray(raw?.at) && raw.at.length === 2 && raw.at.every(value => Number.isFinite(value) && value >= 0 && value <= 1) ? raw.at.map(value => Math.round(value * 1000) / 1000) : null;
  const wind = ['left', 'right'].includes(String(raw?.wind || '').toLowerCase()) ? String(raw.wind).toLowerCase() : null;
  // Sparks, embers and fireflies in the colour they are painted (a gnome's purple sneeze is not
  // a welder's orange), and sparks may burst one way, toward `to`.
  const color = /^#[0-9a-f]{6}$/i.test(String(raw?.color || '').trim()) && ['sparks', 'embers', 'fireflies'].includes(kind) ? String(raw.color).trim().toLowerCase() : null;
  const to = kind === 'sparks' && at && Array.isArray(raw?.to) && raw.to.length === 2 && raw.to.every(value => Number.isFinite(value) && value >= 0 && value <= 1) ? raw.to.map(value => Math.round(value * 1000) / 1000) : null;
  return { kind, at, wind, ...(color ? { color } : {}), ...(to ? { to } : {}) };
}
// The air a chapter's weather calls for, read from the state sheet's plain words. Only what is
// said of the place itself counts: a storm "outside the hull" does not rain on the heroes.
const WEATHER_FX = [
  ['snow', /\b(snow\w*|blizzard|sleet|flurr(y|ies))\b/], ['rain', /\b(rain\w*|downpour|drizzl\w*|monsoon)\b/], ['fog', /\b(fog\w*|mist\w*|haze|hazy|steam\w*|smok\w*)\b/],
  ['sand', /\b(sand ?storm\w*|dust ?storm\w*|blowing sand|driven sand|haboob|simoom)\b/], ['ash', /\b(ash|ashes|ashfall|cinders)\b/], ['dust', /\b(dust\w*|grit)\b/],
  ['frost', /\b(freez\w*|frozen|frost\w*|ic(e|y)|bitter(ly)? cold|sub-?zero|glacial)\b/], ['wet', /\b(swelter\w*|scorch\w*|humid\w*|sultry|stifling|thaw\w*|melt\w*|hot|heat|heatwave)\b/],
];
export function fxFromWeather(weather) {
  const here = String(weather || '').toLowerCase().split(/[;.]/).filter(part => !/\b(outside|beyond|distant|far off|far away|overhead|above deck)\b/.test(part)).join(';');
  if (!here.trim()) return null;
  const kind = WEATHER_FX.find(([, words]) => words.test(here))?.[0];
  return kind ? { kind, at: null, wind: null } : null;
}
// Where things that fall come to rest in a picture: up to three boxes over the floor or flat tops.
export function cleanGround(raw) {
  if (!Array.isArray(raw)) return null;
  const boxes = raw.filter(box => Array.isArray(box) && box.length === 4 && box.every(value => Number.isFinite(value) && value >= 0 && value <= 1) && box[2] > box[0] && box[3] > box[1]).slice(0, 3).map(box => box.map(value => Math.round(value * 1000) / 1000));
  return boxes.length ? boxes : null;
}
// The upper edges of things in a picture on which snow would pile: up to eight lines, left end first.
export function cleanLedges(raw) {
  if (!Array.isArray(raw)) return null;
  const lines = [];
  for (const item of raw) {
    const line = Array.isArray(item) ? item : item?.line;
    if (!Array.isArray(line) || line.length !== 4 || !line.every(value => Number.isFinite(value) && value >= 0 && value <= 1)) continue;
    const [x0, y0, x1, y1] = (line[0] <= line[2] ? line : [line[2], line[3], line[0], line[1]]).map(value => Math.round(value * 1000) / 1000);
    if (x1 - x0 < 0.02 || Math.abs(y1 - y0) > (x1 - x0)) continue; // too short to hold anything, or too steep
    lines.push({ line: [x0, y0, x1, y1], depth: ['near', 'mid', 'far'].includes(item?.depth) ? item.depth : 'mid' });
    if (lines.length === 8) break;
  }
  return lines.length ? lines : null;
}
export function cleanShot(raw, index = 0) {
  const pick = (value, table, fallback) => { const key = String(value || '').toLowerCase().trim().replace(/[\s_]+/g, '-').replace(/-?(shot|level|angle)$/, '').replace(/^close-?up$/, 'close').replace(/^over-the-shoulder$/, 'over-shoulder'); return table[key] ? key : fallback; };
  return {
    size: pick(raw?.size, SHOT_SIZES, ['wide', 'medium', 'close'][index] || 'medium'),
    angle: pick(raw?.angle, SHOT_ANGLES, 'eye'),
    light: text(raw?.light, 120), mood: text(raw?.mood, 60),
    sfx: text(raw?.sfx, 12).replace(/[^\p{L}!?\- ]/gu, ''),
    effect: EFFECTS.includes(String(raw?.effect || '').toLowerCase().trim()) ? String(raw.effect).toLowerCase().trim() : 'none',
  };
}

function panelPrompt(story, picture, { wide, sheet = false, scene = false, simple = false, complaint = [], shot = null, lettered = true, extras = [], models = [], wish = '', staging = [], must = [] }) {
  const inScene = story.cast.filter(c => picture.toLowerCase().includes(c.name.split(' ')[0].toLowerCase()));
  const plan = cleanShot(shot, wide ? 0 : 1);
  const tight = plan.size === 'close' || plan.size === 'detail';
  return [
    `One panel of a comic, a single ${wide ? 'landscape-format' : 'portrait-format'} illustration. Art style: ${story.look}`,
    `It shows: ${picture}`,
    `Camera: ${SHOT_SIZES[plan.size]}. ${SHOT_ANGLES[plan.angle]}.`,
    ...(plan.light ? [`Light: ${plan.light}.`] : []),
    `Mood: ${plan.mood || 'plain and natural'}. Paint exactly this mood and no more.`,
    'Acting: the restraint below is for scenery and spectacle, never for the people. Every visible face shows clearly what that person feels at this moment, and every body shows it too, exactly as the description and the mood say: fear is wide eyes, an open mouth, a body twisting away or running; strain is clenched teeth and tense arms; cold is hunched shoulders; exhaustion is a sagging body. Nobody has a blank face or stands or strolls neutrally unless the description says they are calm. A machine or creature shows it through posture and movement.',
    'Direction: this is one beat of a story, not a poster or a cover. Use restraint. One clear focal point, a simple readable composition, a quiet background with little detail. People look at each other or at what they are doing, never posing for the viewer. Do not add spectacle the description does not ask for: no storm, no crashing waves, no god rays, no glowing haze, no sweeping vista, no distant castle or fleet, no crowd, no heroic stance. A quiet moment must look quiet. Draw it like a comic artist would: economical, clear shapes, deliberate empty space.',
    ...(inScene.length ? ['Characters:', ...inScene.map(c => `- ${c.name}: ${c.look}`)] : []),
    ...(() => {
      const last = name => name.toLowerCase().replace(/^(the|a|an)\s+/, '').split(/\s+/).at(-1);
      const others = [...new Map(extras.filter(extra => picture.toLowerCase().includes(last(extra.name))).map(extra => [extra.name.toLowerCase(), extra])).values()];
      return others.length ? ['Other people in the picture, who are NOT on the model sheet:', ...others.map(extra => `- ${extra.name}: ${extra.look}`)] : [];
    })(),
    'Who is who matters more than anything else in this picture. Each named person appears exactly once. Each keeps their own face, hair and clothes: nobody wears another person\'s coat, hat or colours, and no two people look alike. Anyone named who is not on the model sheet is a different person from all of the sheet\'s characters, with different hair and differently coloured clothes. Do exactly who-does-what as described: the one said to hold a weapon holds it, the one said to raise their hands raises them. Do not add people the description does not mention, and do not leave out anyone it names.',
    ...(sheet ? [`The ${scene ? 'first ' : ''}attached image is the character model sheet. Match faces, hair, clothes and colours to it exactly.`] : []),
    ...(scene ? [`The ${sheet ? 'second' : ''} attached image is an earlier panel of the same scene. Use it only for continuity: the same place, time of day, clothes and props. Do NOT reuse its composition, poses, framing or background layout. This panel has its own camera, given above, and must look clearly different at a glance.`] : []),
    ...models.map(model => `Attached image number ${model.at} is the model sheet of ${model.name}, drawn beside a grey silhouette of a grown person for scale. Match its shape and colours, and above all its size against people, exactly. Do not draw the grey silhouette.`),
    'Positions: put everyone and everything exactly where the description says (behind, below, at the far end, how far away), and have each creature face and attend to what the description says it attends to. A creature said to be unaware of the people does not look at them.',
    ...staging,
    ...(must.length ? ['MUST BE PLAIN IN THE PICTURE. The finished picture is checked against each of these and painted again if one is not unmistakable at a glance:', ...must.map(item => `- ${item}`)] : []),
    `Physical states and gags are drawn so they read at a glance, never subtly: someone stuck is plainly stuck, someone soaked drips, a mess is big enough to see.${physicsOf(story) ? ` The physics of this world are "${physicsOf(story)}"${/cartoon|bouncy|slapstick|rubber|toon/i.test(physicsOf(story)) ? ': exaggerate them broadly, like a cartoon (snow up to the thighs, a spray of snow three times too big, squash and stretch in bodies hit or straining)' : ''}.` : ''}`,
    'Scale: every creature, machine and person keeps the size its description gives, measured against the people in the picture. Something far away is smaller only by perspective, never a different size of thing; something said to be bear-sized is never drawn as big as a house or as small as a dog.',
    ...(tight ? [] : [`Setting, for reference only (show no more of it than this shot needs): ${story.world[0]}`]),
    lettered
      ? `Speech bubbles are added on top afterwards: leave one calm, low-detail area of about a fifth of the picture at the top or in an upper corner (plain wall, sky, shadow or soft background), and keep faces out of it and away from the edges.${plan.size === 'detail' ? '' : ' Show the face of everyone who is named.'}`
      : 'No lettering will be added, so use the whole frame.',
    'Anatomy must be right: each person has exactly two arms, two hands with five fingers, two legs and one head; every limb clearly joins its own body; bodies never merge.',
    ...(wish ? [`The director looked at the previous version of this picture and asks for this change, which comes before everything else: ${wish}`] : []),
    ...(complaint.length ? [`An earlier attempt at this picture was thrown away for these mistakes, so avoid them: ${complaint.join('; ')}.${complaint.some(item => !item.startsWith('Not shown:')) ? ' Choose a simpler pose with both hands of each person clearly placed, and keep every person clearly themselves.' : ''}${complaint.some(item => item.startsWith('Not shown:')) ? ' Make every point of the MUST BE PLAIN list unmistakable this time, even if it costs some subtlety.' : ''}`] : []),
    'A single continuous picture. No text, no lettering, no captions, no speech bubbles, no panel borders, no watermark.',
  ].join('\n');
}

// The painter's brief when the panel has a floor plan (Lorentz, 2026-12-11: "less is more").
// The long brief repeated positions three ways (the picture text, a STAGING list worked out
// from the grid, and the plan), plus rules on restraint, acting and spectacle; where they
// disagreed the painter picked one at random. This one says only: the style, who the people
// are, what happens, and the plan with the camera on it, which is binding.
function leanPrompt(story, picture, { wide, sheet = false, complaint = [], shot = null, lettered = true, extras = [], models = [], wish = '', must = [], plan = [], setAt = 0, still = [] }) {
  const inScene = story.cast.filter(c => picture.toLowerCase().includes(c.name.split(' ')[0].toLowerCase()));
  const framing = cleanShot(shot, wide ? 0 : 1);
  const last = name => name.toLowerCase().replace(/^(the|a|an)\s+/, '').split(/\s+/).at(-1);
  // The same extra can come both from the story's list and from this chapter's: name them once.
  const others = [...new Map(extras.filter(extra => picture.toLowerCase().includes(last(extra.name))).map(extra => [extra.name.toLowerCase(), extra])).values()];
  return [
    `One panel of a comic, a single ${wide ? 'landscape-format' : 'portrait-format'} illustration.`,
    `STYLE: ${story.look}`,
    'CHARACTERS:',
    ...inScene.map(c => `- ${c.name}: ${c.look}`),
    ...others.map(extra => `- ${extra.name} (not on the model sheet): ${extra.look}`),
    ...(sheet ? ['Attached image number 1 is the character model sheet: match faces, hair, clothes and colours to it exactly. Each named character appears once; add nobody who is not named.'] : []),
    ...models.map(model => `Attached image number ${model.at} is the model sheet of ${model.name}, beside a grey figure of a grown person for scale: match its shape, colours and size. Do not draw the grey figure.`),
    `WHAT HAPPENS: ${picture}`,
    ...(must.length ? ['It must read at a glance that:', ...must.map(item => `- ${item}`)] : []),
    ...(physicsOf(story) && /cartoon|bouncy|slapstick|rubber|toon/i.test(physicsOf(story)) ? ['Physical comedy is drawn broadly, like a cartoon: big exaggerated reactions, stuck is plainly stuck, snow sprays big.'] : []),
    ...(framing.mood ? [`MOOD: ${framing.mood}; faces and bodies show it plainly.`] : []),
    `FRAMING: ${SHOT_SIZES[framing.size].split(':')[0]}, from the camera on the plan.`,
    ...plan,
    ...(setAt ? [`Attached image number ${setAt} is the SET: this same place, empty, as it was designed, seen from this camera side. Paint the place exactly as it is there (walls, floor, doors, windows, signs, colours, materials, fixtures); only the people and what they do are new. A closer shot shows only the part of it the camera takes in.`] : []),
    ...(still.length ? ['STILL TRUE FROM EARLIER CHAPTERS (draw it this way):', ...still.map(item => `- ${item}`)] : []),
    'The floor plan wins over anything else: where each person stands, which way the camera looks, which wall each door is in and who is inside which room all come from the plan. Someone in another room or outdoors is seen only through a door or window, or not at all.',
    ...(wish ? [`The director asks for this change, which comes first: ${wish}`] : []),
    ...(complaint.length ? [`An earlier attempt was thrown away for: ${complaint.join('; ')}. Fix that.`] : []),
    lettered ? 'Leave a calm, plain area at the top for speech bubbles that are added later.' : '',
    'A single continuous picture: no text, lettering, speech bubbles, panel borders or watermark.',
  ].filter(Boolean).join('\n');
}

// Whether the plan picture marks the camera. On unless the desk switched it off (Lorentz, 2026-12-11:
// "Maybe we re-add the camera anyways to make it more strict").
const planCamera = story => story?.planCamera !== false;

// The tempo the next chapter must have, from the ones before it. A story that is all peaks has
// no peaks, so the code keeps count rather than trusting the narrator's taste: a quiet chapter
// follows every peak, and at least one chapter in three is quiet.
function tempoFor(earlier) {
  if (!earlier.length) return 'rising'; // a first chapter: the trouble arrives, nothing explodes yet
  const recent = earlier.slice(-2).map(past => past.script.tempo || 'peak'); // chapters from before tempo existed were all action
  if (recent.at(-1) === 'peak') return 'quiet';
  if (recent.length === 2 && recent.every(tempo => tempo !== 'quiet')) return 'quiet';
  return recent.at(-1) === 'quiet' ? 'rising' : 'free';
}
const TEMPO_BRIEF = {
  quiet: 'THIS IS A QUIET CHAPTER ("tempo": "quiet"). First play out the given events honestly, with their cost. After that no new threat, enemy, chase or spectacle arrives. Stay with the people in the aftermath: tending a wound, mending, eating, keeping watch, arguing, counting what is left, a confession, a small kindness or a small meanness. The questions after this chapter are small and personal: who gets the last dry blanket, whether a truth gets told, what someone eats, how someone takes the bad news. Small does not mean empty: it shows who these people are, and it leaves a mark that a later chapter must pay off.',
  rising: 'THIS CHAPTER BUILDS ("tempo": "rising"). Things get more complicated or a problem comes into view, but nothing explodes: no battle, no chase, no monster attack. The questions after it stay at human scale.',
  free: 'TEMPO IS YOURS TO CHOOSE ("tempo": "quiet", "rising" or "peak"). Use "peak" (open danger, a confrontation, something breaks) only if the story so far has earned it and the voted action leads straight into it; otherwise "rising".',
};
// A peak is what is big in this genre (a reveal, a confession, a match), not always a danger.
function tempoBrief(tempo, story) {
  const genre = GENRES[genreOf(story)];
  if (!genre) return TEMPO_BRIEF[tempo];
  if (tempo === 'free') return `TEMPO IS YOURS TO CHOOSE ("tempo": "quiet", "rising" or "peak"). Use "peak" (in this genre: ${genre.peak}) only if the story so far has earned it and the voted action leads straight into it; otherwise "rising".`;
  if (tempo === 'rising') return `THIS CHAPTER BUILDS ("tempo": "rising"). Things get more complicated or a problem comes into view, but the big moment of this genre (${genre.peak}) is still ahead. The questions after it stay at human scale.`;
  return TEMPO_BRIEF[tempo];
}
// What kind of scene each recent chapter was, so the next one is a different kind.
const recentKinds = earlier => earlier.slice(-3).map(past => past.script.kind || past.script.title).filter(Boolean);

// The page: which panels are landscape (16:9) and which portrait (4:5), and how they sit.
// Code rotates through them so no two chapters in a row look alike.
export const LAYOUTS = {
  'wide-top': ['wide', 'tall', 'tall'],      // one strip, then two side by side
  'tall-left': ['tall', 'wide', 'wide'],     // a tall panel on the left, two strips stacked beside it
  'wide-bottom': ['tall', 'tall', 'wide'],   // two side by side, then one strip
  'tall-right': ['wide', 'wide', 'tall'],    // two strips stacked, a tall panel on the right
  strips: ['wide', 'wide', 'wide'],          // three strips
};
const layoutOf = script => (LAYOUTS[script?.layout] ? script.layout : 'wide-top');
const shapesOf = script => LAYOUTS[layoutOf(script)];
function layoutFor(earlier) {
  // 'tall-right' is still drawn for chapters that have it, but no longer handed out: two strips
  // on the left and a tall panel on the right can be read in two orders.
  const names = Object.keys(LAYOUTS).filter(name => name !== 'tall-right');
  return earlier.length ? names[(names.indexOf(layoutOf(earlier.at(-1).script)) + 1) % names.length] : names[0];
}

// The state of the world: the conditions that consequences are worked out from. The narrator
// hands back an updated sheet with every chapter and gets the latest one with the next.
export function cleanState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const state = {
    when: text(raw.when, 80), weather: text(raw.weather, 140), place: text(raw.place, 200), supplies: text(raw.supplies, 240), forces: text(raw.forces, 240),
    people: (Array.isArray(raw.people) ? raw.people : []).map(person => ({ name: text(person?.name, 40), condition: text(person?.condition, 200) })).filter(person => person.name && person.condition).slice(0, 8),
  };
  return state.when || state.weather || state.place || state.people.length ? state : null;
}
function stateBrief(story) {
  const state = story.state;
  if (!state) return 'THE STATE OF THE WORLD is not written down yet. Settle it from the world and the opening (hour, weather and temperature, place, supplies, unseen forces, each hero\'s condition), write the chapter to fit it, and return it in "state".';
  return [
    'THE STATE OF THE WORLD NOW (facts; work out what happens from these, and return the updated sheet in "state"):',
    state.when && `- When: ${state.when}`, state.weather && `- Weather and temperature: ${state.weather}`, state.place && `- Place: ${state.place}`,
    state.supplies && `- Supplies: ${state.supplies}`, state.forces && `- Unseen forces: ${state.forces}`,
    ...state.people.map(person => `- ${person.name}: ${person.condition}`),
  ].filter(Boolean).join('\n');
}

// How readers steer. 'questions': three small questions about what happens next, each with three
// one-sentence alternatives; every winner happens. 'decision': one dilemma with a few plans.
const styleOf = story => (story.pollStyle === 'decision' || story.pollStyle === 'questions' ? story.pollStyle : config.pollStyle);
const asksOf = chapter => (chapter?.script?.questions?.length ? chapter.script.questions : null);
const askKey = (n, index) => `${n}-q${index + 1}`;
const hasVotes = chapter => { const asks = asksOf(chapter); return asks ? asks.some((ask, index) => quickTally(askKey(chapter.n, index), ask.options.length).some(Boolean)) : quickTally(chapter.n, chapter.script.options.length).some(Boolean); };
export function fortuneOf(d20) {
  if (d20 === 1) return 'the cruellest way: these things happen in the worst way they could, and something is lost for good';
  if (d20 <= 7) return 'unkindly: these things happen, and they cost the heroes more than they would expect';
  if (d20 <= 14) return 'evenly: these things happen much as one would expect, with some good and some bad in them';
  if (d20 <= 19) return 'kindly: these things happen, and the heroes come out of them a little better than they feared';
  return 'the kindest way: these things happen in the best way they could';
}

function narratorPrompt(story, chapter) {
  const earlier = [];
  for (let n = 1; n < chapter.n; n += 1) {
    const past = loadChapter(SID(), n);
    if (past?.script) earlier.push(past);
  }
  const recaps = earlier.map(past => `Chapter ${past.n}, "${past.script.title}": ${past.script.recap}`);
  const previous = earlier.at(-1);
  const last = isLast(story, chapter.n);
  const left = story.totalChapters ? story.totalChapters - chapter.n : Infinity;
  const note = [story.nextNote, chapter.directorNote].filter(Boolean).join('\n');
  const tempo = last ? 'free' : tempoFor(earlier);
  const asking = styleOf(story) === 'questions';
  const layout = layoutFor(earlier);
  const genre = GENRES[genreOf(story)];
  const system = [
    `You are the narrator of a ${genre ? `${genre.label.toLowerCase()} ` : ''}comic. You write the next chapter from what is given: the events that must happen in it, how kindly fortune treats them, and the story so far. The genre, given in the user message, decides what a chapter is made of: follow it.`,
    'Write tight, concrete comic writing in plain words: short captions, dialogue that sounds spoken. One chapter is one scene in one place, in which one thing happens and one problem comes to a head. Do not cram: introduce at most one new name (person, place, creature or thing) per chapter and say in plain words what it is the moment it appears. A reader who knows only this chapter must be able to follow it. Keep it suitable for a general audience (peril is fine, nothing graphic).',
    'Stay consistent with the world, the cast and the facts so far. Never contradict an established fact. Honour the given events and how fortune treats them exactly: do not soften a failure or undo a success.',
    [
      'HOW THINGS TURN OUT. This is not a fairy tale, and it is not a morality play either. What happens follows from the state of the world (given in the user message: the hour, the weather and temperature, the place, the supplies, what unseen forces are doing, and each person\'s condition), from the events given for this chapter, and from fortune.',
      '- Work it out from the state. Before deciding what an action leads to, look at the conditions: how cold it is and for how long, how hungry and tired each person is, what they have with them, how far things are, what time it is, what the magic or the gods of this world are doing. The same act has different results in different conditions.',
      '- Who the heroes are is found out as the story goes. Do not narrate their past or explain their personality; let it show in what they do, say and choose in this chapter, and let small things about them surface over time. The story is not planned around them: things happen, and they deal with them as the people their sheets say they are.',
      '- Work from the character sheets. Each hero has a sheet in the cast list: abilities from 3 to 18 (10 is an ordinary adult), trained skills, weaknesses and what they carry. What a hero attempts and how it goes follows from it: the one with strength 8 does not force the door, the expert does the skilled thing well unless hurt or fortune says otherwise, a weakness gets in the way when it applies. Let the right person do each job, and let it show when the wrong one has to. Their condition in the state (cold, injured, exhausted) lowers what the sheet allows.',
      '- Proportion. Size every effect by what would really follow in the time that has actually passed, for people who use the obvious remedies they have. An hour of cold gives numb, clumsy fingers, not frostbite; a missed meal gives a bad temper, not starvation. Serious harm needs a serious cause that is on the page. The same goes for supplies and machines: fuel, charge, air, food and ammunition run down at a rate that fits how the heroes got this far, so a battery that worked for weeks does not lose a quarter of its charge in a few minutes without a cause the reader is shown and told. Avoid exact figures (percentages, counts, minutes) unless the state gives them; once you state one, later chapters must add up with it.',
      '- Often nothing much happens. Many actions have no notable consequence at all, and that is a true outcome: say so plainly and move on. Never inflate or invent a consequence to make a choice matter.',
      '- Some effects are diffuse. A choice may only shift a mood, cost a little time, use up a little of something, or make a later thing slightly more or less likely. Show that lightly; do not turn it into an event.',
      '- Some things happen with no one causing them. Weather turns, night falls, a tide comes in, people elsewhere go about their own business, the unseen forces of this world move for their own reasons. These come from the state and the world\'s rules, not from the heroes\' deeds, and they may help or hinder without being a reward or a punishment.',
      '- No convenience. Whatever turns up must be something this world would plausibly put there at this hour, whether it helps or hurts. Nothing appears just because the heroes need it or the plot does, and a wrong turn does not happen to lead where they wanted to go.',
      '- What does change, lasts. Injuries heal at the speed injuries heal; broken things stay broken; used supplies are gone; people remember. A hero can be hurt badly, leave, or die if that is honestly where the conditions, the events and fortune lead. If events put the objective out of reach, follow that; never steer back toward the plan.',
    ].join('\n'),
    'Reply with one JSON object only, no markdown, in this shape:',
    '{',
    '  "title": "chapter title, at most 6 words",',
    '  "kind": "what kind of chapter this is, 2 to 6 words, e.g. questioning a witness / a walk with the dog / a sparring match / a date that goes wrong",',
    '  "recap": "one or two sentences of what happened, for your own memory",',
    '  "panels": [ exactly 3 panels: { "picture": "what the painter paints: who is in it (at most 3 characters, by name; often 1 or 2 is better), exactly what each is doing with their hands and eyes, the expression on each face and what their body shows (e.g. wide-eyed and flinching back; jaw set, shoulders hunched; slumped and grey with tiredness), and the few things around them that matter. Plain and physical, at most 60 words. No adjectives of grandeur. No text in the picture.", "shot": { "size": "wide | full | medium | close | detail | over-shoulder", "angle": "eye | low | high | top | side | behind", "light": "where the light comes from and how strong, at most 12 words", "mood": "at most 4 words, matching what happens in this panel, e.g. tense and still / weary / playful / sudden alarm", "sfx": "almost always empty. At most one panel in a chapter, and only at a true peak (a blast, a crash, a blow), may carry one comic sound word of at most 10 letters such as KRAK! or WHAM!; it bursts across the whole screen as that panel is revealed", "effect": "none | rain | snow | fog | dust | ash | frost | wet | dark | sparks | embers | fireflies | glare | flicker | shake | flash: a light moving effect the page lays over this picture. Only what is physically in this very panel. Atmosphere is welcome wherever the scene has it: rain or snow falling or blown where the picture is, fog, steam or cold breath drifting, dust in a beam of light, ash falling, frost when the place is freezing and getting colder (ice creeps over the picture), wet when it is hot, humid or thawing (water beads and runs down the picture), dark when someone or something lurks half seen in the dark (shadow gathers over it), embers from a fire, fireflies, glare from the sun or a strong lamp, flicker from a failing lamp. Impact is rare: sparks from a weld, a short circuit or crackling magic (it wins over weather: the page keeps the weather of the place falling under it), shake for one hard impact or blast, flash for lightning or an explosion. none when the air is clear and still." }, "caption": "narration box, at most 20 words, or empty string", "lines": [ { "speaker": "name", "text": "at most 16 words" } ], "must": [ 2 to 5 short statements that anyone could check by looking at this picture alone; see WHAT EACH PICTURE MUST SHOW ] } ],',
    last
      ? '  "tempo": "quiet | rising | peak",\n  "dilemma": "",\n  "options": [],'
      : asking
        ? '  "tempo": "quiet | rising | peak",\n  "questions": [ exactly 3 questions about what happens next: { "about": "2 to 4 words naming who or what this one is about, e.g. Tomas\'s hands / The river / Maren", "options": [ exactly 3 alternatives, each ONE short plain sentence of at most 14 words saying what happens, e.g. Tomas warms his hands in his armpits. ] } ],'
  : '  "tempo": "quiet | rising | peak",\n  "dilemma": "the one question the heroes must answer right now, as a plain question of at most 22 words that names what is at stake, e.g. The bridge guard wants a name. Who does Maren say she is?",\n  "options": [ 2 or 3 different answers to the dilemma: { "label": "what they do, imperative, plain words, at most 8 words", "detail": "one sentence: what it could win, but what it puts at risk" } ],',
    '  "consequences": [ up to 3 lasting changes this chapter caused, each one plain sentence naming who or what and how it limits them from now on, e.g. \\"Tomas\'s left hand is crushed; he cannot pick locks with it.\\" Only what really follows; an empty list is right when nothing lasting happened, and that is common. ],',
    '  "state": { "when": "time of day and day of the journey, moved on by however long this chapter really took, e.g. late afternoon, day 2", "weather": "weather and temperature in plain terms", "place": "where they are now, with the shelter and ways out that matter", "supplies": "food, water, fuel, tools and money that matter, and how much is left", "forces": "what the unseen things of this world (magic, spirits, the enemy elsewhere, the season) are doing right now; none if nothing", "people": [ { "name": "each hero by name", "condition": "one line: hunger, tiredness, warmth, injuries, mood" } ] },',
    '  "extras": [ everyone who appears in a picture or speaks and is not one of the heroes: { "name": "the name or plain label you use for them in the pictures, e.g. Sergeant Vane / the ferryman", "look": "for the painter, at most 30 words: man or woman, age, build, hair, clothes with their colours. Clearly different from every hero: other hair, other colours, no garment a hero is known by. For a creature or a machine instead: its body, colour and limbs, every trait the story relies on written as something the eye can see (a blind creature has no eyes at all, only smooth skin where eyes would be; a deaf one has no ears; an armoured one has visible plates), and ALWAYS its exact size against a grown person, e.g. shoulder-high to a man on all fours and as long as two men lying down.", "returns": true if this one will plainly matter again (a pursuer, a rival, a companion), else false } ],',
    '  "facts": [ up to 3 short new facts about the world that later chapters must respect ]',
    '}',
    'Each panel has its own picture, and a caption, lines, or both; at most 2 lines per panel, because the lines become speech bubbles inside the picture and must leave it visible. Whoever speaks in a panel must be in its picture, face visible.',
    [
      'CLARITY COMES FIRST. The reader sees only the three pictures, the captions and the lines. Nothing in your plan, the recap or the course you were given reaches them. A chapter nobody can follow has failed, however good the idea.',
      '- The three panels are three moments of one scene, minutes apart, each following from the one before. Do not summarise a journey, a fight and its aftermath in three panels; pick the one stretch that matters and show it. If the place changes between two panels, the caption of the later one opens by saying where they are now.',
      '- Nobody acts on the heroes from off the page. Whoever stops, helps, threatens or captures them is seen in a picture, and named for what they are in that panel\'s caption or lines (for example: "Fort guards level their bayonets."), before or as they act.',
      '- People act. What a person feels in a panel must be visible on their face and in their body, and the picture says it for each person in it: fear, strain, pain, relief, anger, cold, exhaustion. Nobody stands or walks about neutrally while something is at stake. Keep it true to size: terror when chased, a tight mouth when annoyed, ease when it really is a quiet moment.',
      '- Each picture says who is in it by name, where each of them stands and who faces whom. If one person points a weapon at another, say exactly who holds it and at whom. Every hero who is present is named in the picture; do not leave one out and do not let the painter guess.',
      '- A lie, a bluff, a disguise or a trick is invisible in a drawing, so a caption says it outright in plain words (for example: "Maren lies: she passes herself off as an officer with two prisoners."). The same goes for a plan, a thought or a reason that the pictures cannot show.',
      '- Captions tell what happens, literally: who does what. No hints, no themes, no poetry ("gambles on her faded coat" tells the reader nothing). A caption does not repeat what the picture already shows, and does not pack in three facts.',
      '- Before you answer, read only your captions and lines in order, as a stranger. Could they say what happened, who each speaker is, and why the chapter ends where it does? If not, rewrite.',
    ].join('\n'),
    [
      'WHEN THERE IS A DANGER. Only when a creature, a pursuer or a physical hazard is really in this chapter; many chapters and many genres have none, and then these rules do not apply. Never add a danger so that they do.',
      '- A danger that is near stays on the page until it is dealt with. Once a creature, a pursuer or a hazard is within sight or earshot in this chapter, EVERY later panel accounts for it. Each picture says where it is relative to the heroes, with a direction and a rough distance tied to a landmark ("ten metres behind them at the far end of the bridge, half inside the booth, its back to them"), and that position only changes if a panel shows it move. If it is not in the frame, the caption of that panel still says where it is and what it is doing right now. The reader must never wonder where the monster went.',
      '- Say why the heroes are not dead yet. If a danger is close and the heroes do anything other than flee or fight, the same panel states in plain words the fact that makes that sensible, even if an earlier chapter already said it: "It is blind. It hunts by sound, and right now the rattling door has all its attention." A hero who goes still, hides or waits is shown doing it as a tactic, with the reason in the caption, never as idling. Nobody adjusts a coat, tucks hands away or looks around mildly while something that can kill them is a few steps off, unless the caption says exactly why that small act matters for survival.',
      '- What a creature can and cannot do is shown, then said. A trait the story leans on (it is blind, it hunts by sound, it fears light) must be visible in how the creature is drawn and must be said in plain words in a caption or a line of THIS chapter the first time it matters here. Never rely on the reader remembering it, and never leave it only in your notes.',
      '- What a creature is paying attention to is part of the picture: say what it faces and what it is busy with. A hunter that has not noticed the heroes faces away from them and is occupied; one that has noticed them faces them, and then they react at once.',
      '- A danger in a picture is never background. If a creature, a pursuer or a hazard is in the frame, the picture says who has seen it and how their body shows it (looking back, flinching, running, bracing a door), and a caption or a line in that panel says in plain words what it is and what it wants ("The Undertow\'s blind hunter has found them."). People who are being chased look chased. If nobody has noticed it yet, the caption says so. Jargon in a line ("hunter clearance: three seconds") does not count as telling the reader.',
    ].join('\n'),
    [
      'WHAT EACH PICTURE MUST SHOW ("must"). Each painted picture is checked against this list by someone who sees only the picture, and painted again if an item is not plainly there. So every item is one short statement about what can be seen, true to the story at this moment:',
      '- Where people and things are, against a landmark: "Trundle is in the alley, outside the open back door, not in the kitchen."',
      '- Anything carried, worn, held or shut inside something: say that it is NOT visible, or exactly how it shows: "The gnome is not visible: it is shut inside Trundle\'s hatch."',
      '- What each person in danger or in a hurry shows in face and body, matching the situation and not only the line they speak: if they are being chased, they look it ("Marisol glances back toward the back door, tense, breathing hard."), even in a pause.',
      '- Physical states the story relies on, drawn big enough to read at a glance: "The man\'s legs are buried in snow up to his shins; he cannot lift his feet."',
      '- Traces that show where someone came from: tracks, a trail, a wake, an open door behind them, all leading back the way they really came on the plan ("Trundle\'s plough tracks lead from the back door to where it stands.").',
      'Never list what the picture cannot show (thoughts, sounds, names, what happened earlier). Keep each item under 20 words.',
    ].join('\n'),
    'CINEMATOGRAPHY. You are also the director of photography; plan the three shots like a good comic artist. The three panels must use three different shot sizes and should not all share one angle. The page layout changes from chapter to chapter, and the user message says which panels are landscape and which portrait this time; compose each picture for its format. Landscape suits a place, a group, or movement across the frame; portrait suits one or two figures, a face, height, or a look down or up. One panel places the reader in the scene, but it does not have to be the first and it does not have to be a vista: a wide or full shot of the people where they are is usually better than scenery. The others move in: a medium shot, a close-up of a face, a detail of hands or an object, an over-the-shoulder look at what someone sees. Vary which panel carries the widest shot. Match the mood to the beat. Most beats are small (talking, waiting, looking, deciding) and must be staged small, still and plain. Allow at most one dramatic picture per chapter, and only where something dramatic actually happens in that panel. Never ask for storms, crashing waves, epic vistas or heroic poses as decoration. Each picture shows one moment and one action.',
    last ? 'This is the final chapter: bring the story to a satisfying end and leave "dilemma", "questions" and "options" empty.'
      : asking ? [
        'WHAT COULD HAPPEN NEXT. After the panels, write three small separate questions about what happens next, each with three alternatives. One alternative of every question will happen in the next chapter:',
        '- Each alternative is one short sentence in plain words, present tense, third person, stating a thing that happens or that someone does or feels. No reasons, no "but", no risks spelled out, no consequences explained. For example: "Tomas warms his hands in his armpits." / "Tomas lights a fire with the last oil." / "Tomas gets frostbite."',
        '- The three questions are about three different things, the kind of thing this genre turns on (the user message says what the questions are usually about in it). For example: one about what a hero does or says about the most pressing thing; one about what the world or someone else does next (a witness, a rival, a neighbour, the dog, the weather, plain luck good or bad); one about how another hero takes it (their mood, loyalty or initiative). Vary this from chapter to chapter.',
        '- Within a question the three alternatives are really different turns, not shades of one. Include the plain common-sense one where there is one, and at least one that is bad or awkward for the heroes. Ordinary and small alternatives are welcome; they do not all have to be dramatic.',
        '- The questions are independent: any alternative must be able to happen together with any alternative of the other two questions, in any of the 27 combinations. So no alternative may settle, repeat or contradict what another question asks.',
        '- Every alternative follows from what this chapter shows and respects the lasting consequences; it uses only people, places and things the chapter has shown or named.',
        '- End the chapter on an open moment: the situation is clear and unresolved. Do not make the characters list the alternatives in their lines.',
      ].join('\n') : [
        'THE DECISION. The chapter ends on a dilemma, and one of its options is what the heroes do next. The chapter exists to set that choice up. Build it backwards from the dilemma:',
        '- Panels 1 and 2 show the situation and the problem arriving. Panel 3 puts the dilemma on the page: a character says out loud, in plain words, what they must choose between or why they cannot do everything, and the chapter stops there, before anyone acts.',
        '- The dilemma is immediate and concrete (what do they do next?), never a vague "how should they proceed" and never about the journey in general. Its size matches the chapter\'s tempo: most dilemmas are small or middling, so that the rare big one lands.',
        '- Each option is a direct answer to the dilemma that the heroes could start doing now, using only people, places and things this chapter has shown or named. Never bring in a name, power or faction in an option that the chapter did not show and explain.',
        '- Find the dilemma, do not manufacture it. Ask: at this exact moment, what would these particular people really disagree about? The best dilemmas come from the heroes wanting different things, from not knowing something, from having to trust or refuse someone, or from two real needs that cannot both be met. Never invent a scarcity or a rule just to force a choice (one last tin of oil, only one may go), and never build a dilemma on a problem that common sense solves for free.',
        '- The common-sense test: before you write the options, list to yourself the five things a practical adult would do in this spot. If one of them plainly solves the problem at no cost, the dilemma is fake; pick a different one. The sensible, obvious moves must either be among the options or be visibly impossible in the panels.',
        '- Every gain and every price must be physically and logically true, and must still matter an hour later. A price that wears off by itself (cold hands that warm up again) is not a price.',
        '- Write 2 or 3 options: only as many as are really worth arguing for. They are different kinds of choice, not flavours of one, and each is something at least one hero would honestly argue for. None is obviously right or obviously foolish.',
        'Before you answer, check your own work: could someone who read only these three panels explain what each option means and why it is tempting? If not, rewrite panel 3 and the options.',
      ].join('\n'),
  ].join('\n');
  const user = [
    `STORY: ${story.title}. ${story.tagline}`,
    `WORLD:\n${story.world.map(line => `- ${line}`).join('\n')}`,
    `CAST:\n${castLines(story)}`,
    story.rules?.length ? `RULES OF THIS WORLD (never break them):\n${story.rules.map(line => `- ${line}`).join('\n')}` : '',
    story.objective ? `THE HEROES' OBJECTIVE: ${story.objective}${story.stakes ? `\nIF THEY FAIL: ${story.stakes}` : ''}${story.opposition ? `\nIN THEIR WAY: ${story.opposition}` : ''}\nA reader should always know what they are after, but not every chapter has to advance it: some chapters are about the people, and some set the heroes back for good.` : '',
    genreBrief(story, recentKinds(earlier)),
    stateBrief(story),
    story.marks?.length ? `LASTING CONSEQUENCES OF EARLIER CHOICES (all still true; they limit the heroes now, and this chapter must respect and show them where they apply):\n${story.marks.map(mark => `- (chapter ${mark.n}) ${mark.text}`).join('\n')}` : '',
    Object.keys(story.extras || {}).length ? `PEOPLE AND CREATURES MET SO FAR (if one returns, use exactly the same name and copy the same look word for word; its size never changes, and the picture says how big it is against the heroes):\n${Object.entries(story.extras).map(([name, look]) => `- ${name}: ${look}`).join('\n')}` : '',
    story.facts.length ? `FACTS SO FAR:\n${story.facts.map(fact => `- ${fact}`).join('\n')}` : '',
    recaps.length ? `STORY SO FAR:\n${recaps.join('\n')}` : '',
    previous ? `PREVIOUS CHAPTER IN FULL:\n${JSON.stringify({ title: previous.script.title, panels: previous.script.panels.map(({ caption, lines }) => ({ caption, lines })) })}` : '',
    chapter.chosen
      ? chapter.chosen.picks?.length
        ? `WHAT HAPPENS IN THIS CHAPTER. All of these happen, exactly as worded, and the chapter is about them:\n${chapter.chosen.picks.map((pick, index) => `${index + 1}. (${pick.about}) ${pick.label}`).join('\n')}\nFORTUNE: ${chapter.chosen.outcome}.\nWeave the three into one scene with cause and effect between them. Every action needs a reason the page gives: if they pull people apart, say why each goes where they go, keep what each carries with them, and show any regrouping or hand-over on the page. If one of them is a piece of luck, it is given and it stands; you add no luck of your own. Show what each one costs or changes.`
        : `WHAT THE HEROES DO: "${chapter.chosen.label}" (${chapter.chosen.detail})\nFORTUNE: ${chapter.chosen.outcome}.\nShow this action and this exact outcome first, and make its cost visible on the page.`
      : story.coldOpen
        ? `${story.backstory ? `BACKSTORY (not yet shown on the page; let it surface over later chapters): ${story.backstory}\n\n` : ''}OPENING SITUATION: ${story.opening}\n\nThis is the first chapter, and it is a cold open: start in the middle of a scene, with no narrated history and no formal introductions. In the middle of a scene does not mean in the middle of a chase, a fight or an escape: open on the heroes at what they were doing when the story's first turn shows (a clue, a letter, a stranger, a puppy, a rival, a bad sign), so that the reader meets them as people first. A cold open still has to be understood: the first caption says in one plain sentence what is happening this minute and what the heroes want. Let names and what the heroes are after come out in what they say and do under pressure. End on the first decision.`
        : `${story.backstory ? `BACKSTORY (shown on the page before chapter 1): ${story.backstory}\n\n` : ''}OPENING SITUATION: ${story.opening}\n\nThis is the first chapter, and the reader knows nothing yet. Panel 1 establishes the world. Introduce each hero by name, show who they are to each other, and make what they are after and what it will cost unmistakable in a caption or a line. The adventure has not begun yet: nothing has been stolen, won or escaped from off the page. Show the trouble or the chance arriving, and end on the first decision, which is the heroes' first step.`,
    last ? '' : tempoBrief(tempo, story),
    `PAGE LAYOUT FOR THIS CHAPTER: ${LAYOUTS[layout].map((shape, index) => `panel ${index + 1} is ${shape === 'wide' ? 'landscape (16:9)' : 'portrait (4:5)'}`).join(', ')}.`,
    story.direction ? `DIRECTOR'S STANDING DIRECTION (follow it, never mention it):\n${story.direction}` : '',
    note ? `DIRECTOR'S NOTE FOR THIS CHAPTER (work it in, never mention it):\n${note}` : '',
    story.totalChapters
      ? `Write chapter ${chapter.n} of ${story.totalChapters}.${!last && left <= 2 ? ' The end is near: steer toward the finale.' : ''}`
      : `Write chapter ${chapter.n}. The story is open-ended: keep it moving and deepening, and do not wrap it up.`,
  ].filter(Boolean).join('\n\n');
  return { system, user, last, tempo, asking, layout, note: story.nextNote || '' };
}

const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// Returns a cleaned script or throws with a message the narrator can act on.
export function validateScript(raw, { last = false, strict = false, known = '', tempo = 'free', asking = false, layout = null, cast = [], level = null, start = [] } = {}) {
  const problems = [];
  const script = {
    title: text(raw?.title, 80), recap: text(raw?.recap, 500), dilemma: last ? '' : text(raw?.dilemma, 220),
    state: cleanState(raw?.state),
    panels: [], options: [], facts: [], layout: layoutOf({ layout: layout || raw?.layout }),
    tempo: ['quiet', 'rising', 'peak'].includes(String(raw?.tempo).toLowerCase().trim()) ? String(raw.tempo).toLowerCase().trim() : (tempo === 'free' ? 'rising' : tempo),
    consequences: (Array.isArray(raw?.consequences) ? raw.consequences : []).map(item => text(item, 220)).filter(Boolean).slice(0, 3),
    kind: cleanKind(raw?.kind),
  };
  if (strict && tempo !== 'free' && script.tempo !== tempo) problems.push(`this chapter must be "tempo": "${tempo}", and its panels and dilemma must really be that`);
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
    const must = (Array.isArray(panel?.must) ? panel.must : []).map(item => text(item, 160)).filter(Boolean).slice(0, 5);
    script.panels.push({ picture, shot: cleanShot(panel?.shot, script.panels.length), caption, lines, must, ...(panel?.stage ? { stage: panel.stage } : {}) });
  }
  // Staging on the floor plan: every panel says where the camera and everyone stands, and code
  // checks the moves against the plan's doors. Without a plan only the shape is kept.
  if (level) {
    const staging = [];
    const stages = script.panels.map((panel, index) => cleanStage(panel.stage, level, staging, `panel ${index + 1}: `));
    const checked = checkStaging(level, stages, { start, heroes: cast, pictures: script.panels.map(panel => panel.picture), sizes: script.panels.map(panel => panel.shot.size), musts: script.panels.map(panel => panel.must) });
    script.panels.forEach((panel, index) => { panel.stage = checked.stages[index]?.camera ? checked.stages[index] : null; });
    script.changes = cleanChanges(raw?.changes, level);
    if (strict) problems.push(...[...staging, ...checked.problems].slice(0, 6));
  } else script.panels.forEach(panel => { if (panel.stage) panel.stage = cleanStage(panel.stage); });
  script.extras = cleanExtras(raw?.extras);
  if (strict && cast.length) {
    // The page must be readable: whoever speaks is in the picture, and whoever is not a hero
    // has a look the painter can follow instead of borrowing a hero's.
    const first = name => name.toLowerCase().replace(/^(the|a|an)\s+/, '').split(/\s+/).at(-1);
    const heroes = cast.map(name => name.toLowerCase());
    const isHero = speaker => heroes.some(hero => hero === speaker.toLowerCase() || hero.split(/\s+/)[0] === speaker.toLowerCase().split(/\s+/)[0]);
    script.panels.forEach((panel, index) => {
      const picture = panel.picture.toLowerCase();
      for (const line of panel.lines) {
        if (!line.speaker || panel.shot.size === 'detail') continue; // a detail shot may carry a voice from outside the frame
        const key = isHero(line.speaker) ? line.speaker.toLowerCase().split(/\s+/)[0] : first(line.speaker);
        if (!picture.includes(key)) problems.push(`panel ${index + 1}: ${line.speaker} speaks but its "picture" does not name them; name everyone who is there and say where they stand`);
        if (!isHero(line.speaker) && !script.extras.some(extra => first(extra.name) === first(line.speaker))) problems.push(`${line.speaker} is not a hero, so "extras" must give their look for the painter`);
      }
      if (panel.caption.split(/\s+/).length > 26) problems.push(`panel ${index + 1}: the caption is too long; at most 20 words, saying plainly who does what`);
      if (!panel.must.length) problems.push(`panel ${index + 1}: "must" is empty; list what this picture must plainly show`);
    });
  }
  if (strict && new Set(script.panels.map(panel => panel.shot.size)).size < script.panels.length) problems.push('the three panels must use three different shot sizes (for example wide, medium, close)');
  script.questions = [];
  const asks = Array.isArray(raw?.questions) ? raw.questions.filter(item => item && typeof item === 'object') : [];
  if (!last && (asks.length || asking)) {
    // Three questions about what happens next; each alternative is one short sentence.
    for (const ask of asks.slice(0, 3)) {
      const options = (Array.isArray(ask.options) ? ask.options : []).map(option => ({ label: text(typeof option === 'string' ? option : option?.label, 140) })).filter(option => option.label).slice(0, 4);
      const about = text(ask.about, 40);
      if (!about) problems.push('a question has no "about"');
      if (options.length < 2 || new Set(options.map(option => option.label.toLowerCase())).size !== options.length) problems.push(`question "${about}" needs different alternatives`);
      script.questions.push({ about, options });
    }
    if (script.questions.length < (strict ? 3 : 1) || asks.length > 3) problems.push('"questions" must hold exactly 3 questions');
    script.dilemma = '';
    if (strict) {
      const shown = `${script.panels.map(panel => `${panel.caption} ${panel.lines.map(line => `${line.speaker} ${line.text}`).join(' ')}`).join(' ')} ${known}`.toLowerCase();
      for (const ask of script.questions) {
        if (ask.options.length !== 3) problems.push(`question "${ask.about}" must have exactly 3 alternatives`);
        for (const option of ask.options) {
          if (option.label.split(/\s+/).length > 18 || /[.!?].+[.!?]/.test(option.label)) problems.push(`alternative "${option.label}" must be one short sentence of at most 14 words`);
          const names = option.label.split(/\s+/).slice(1).map(word => word.replace(/[^\p{L}'-]/gu, '').replace(/'s$/, '')).filter(word => /^\p{Lu}\p{Ll}{2,}/u.test(word));
          const unknown = [...new Set(names)].filter(name => !shown.includes(name.toLowerCase()));
          if (unknown.length) problems.push(`alternative "${option.label}" relies on ${unknown.map(name => `"${name}"`).join(', ')}, which this chapter's captions and lines never show`);
        }
      }
    }
  } else if (!last) {
    const options = (Array.isArray(raw?.options) ? raw.options : [])
      .map(option => ({ label: text(option?.label, 90), detail: text(option?.detail, 240) }))
      .filter(option => option.label);
    const distinct = new Set(options.map(option => option.label.toLowerCase()));
    if (options.length < 2 || options.length > 4 || distinct.size !== options.length) problems.push('"options" must hold exactly 3 different actions');
    script.options = options.slice(0, 4);
    // The narrator's own reply is held to more than a director's edit: the vote has to make
    // sense to someone who read only this chapter.
    if (strict) {
      if (script.dilemma.length < 15 || !script.dilemma.includes('?')) problems.push('"dilemma" must be one plain, concrete question the heroes face right now');
      for (const option of script.options) if (option.detail.length < 25) problems.push(`option "${option.label}" needs a "detail" sentence saying what it could win and what it risks`);
      const shown = `${script.dilemma} ${script.panels.map(panel => `${panel.caption} ${panel.lines.map(line => `${line.speaker} ${line.text}`).join(' ')}`).join(' ')} ${known}`.toLowerCase();
      for (const option of script.options) {
        // Names are capitalised words that do not open a sentence.
        const names = `${option.label}. ${option.detail}`.split(/(?<=[.!?:;])\s+/).flatMap(sentence => sentence.split(/\s+/).slice(1)).map(word => word.replace(/[^\p{L}'-]/gu, '').replace(/'s$/, '')).filter(word => /^\p{Lu}\p{Ll}{2,}/u.test(word));
        const unknown = [...new Set(names)].filter(name => !shown.includes(name.toLowerCase()));
        if (unknown.length) problems.push(`option "${option.label}" relies on ${unknown.map(name => `"${name}"`).join(', ')}, which this chapter's captions and lines never show; set it up in the panels or word the option with what the reader has seen`);
      }
    }
  }
  script.facts = (Array.isArray(raw?.facts) ? raw.facts : []).map(fact => text(fact, 200)).filter(Boolean).slice(0, 3);
  if (problems.length) throw new Error(`script rejected: ${problems.join('; ')}`);
  return script;
}

export function cleanExtras(raw) {
  return (Array.isArray(raw) ? raw : []).map(item => ({ name: text(item?.name, 50), look: text(item?.look, 260), ...(item?.returns === true ? { returns: true } : {}) })).filter(item => item.name && item.look).slice(0, 5);
}

// The fail-safe for decision points: a second reader with no stake in the script tries to break
// the dilemma (an obvious free way out, a price that is not real, an option nobody would take).
// Returns the problems it found; an empty list passes. A failed check never blocks a chapter.
async function critique(story, script, level = null) {
  const space = level ? '\nAlso check the space, using the floor plan and the staging given with each panel: flag it when someone moves toward the people or the danger they are getting away from; when a pursuer or a crowd is suddenly ahead of them or changes side without a way round; when something the heroes put down to block pursuers lies across their own way out; when they go through a door the reader was never shown or told about; or when they are somewhere new and the page does not say how they got there.' : '';
  const system = (script.questions?.length ? [
    'You are a sceptical, practical reader checking the vote at the end of a comic chapter before readers see it. Readers answer three small questions about what happens next; each has three one-sentence alternatives, and the winner of every question will happen in the next chapter. You did not write it and you are hard to please. Judge by common sense and by how real people and the real world behave.',
    'Try to break it:',
    '1. Could each alternative plausibly happen next, given what the panels show and what is still true from earlier chapters? Flag any that contradicts the chapter, or that makes no physical or human sense.',
    '2. Within each question, are the three alternatives really different turns? Flag near-duplicates.',
    '3. Can any alternative happen together with any alternative of the other two questions? Flag pairs that contradict each other, or one question that settles another.',
    '4. Is each alternative one short, plain sentence that someone who read only this chapter would understand at once? Flag vague or overloaded ones.',
    '5. Are the three questions about three different things?',
    'Also read the three panels themselves as a stranger who sees only the pictures, captions and lines of this chapter. Flag it when a danger that is close in one panel is missing or ignored in the next without the page saying where it went; when someone reacts in a way that makes no sense for what the pictures show (calm, idle or fussing with clothes beside something that can kill them) and no caption gives the reason; or when you cannot tell where people and threats are relative to each other.',    'Be concrete and brief. Reply with one JSON object only: { "verdict": "ok" or "redo", "problems": [ up to 4 short sentences, each naming the alternative and the common-sense reason ], "better": "" }. Say "redo" only for flaws a normal reader would notice; small quibbles are "ok".',
  ].join('\n') : [
    'You are a sceptical, practical reader checking the decision at the end of a comic chapter. You did not write it and you are hard to please. Judge it by common sense and by how real people behave, not by story convention.',
    'Try to break it:',
    '1. The free way out. Is there an ordinary, obvious thing a practical adult would do here that solves the problem at little or no cost and is not among the options (and that the chapter does not show to be impossible)? If so the dilemma is fake.',
    '2. True prices. For each option: would the gain really follow, and is the price real, physically and logically, and still a problem an hour later? Flag prices that would wear off, never happen, or do not follow from the action.',
    '3. Would anyone? Would a sensible person in this exact spot seriously consider each option? Flag any that only exists to fill the list.',
    '4. Does it matter? Would the story really go differently depending on the choice? Flag a choice whose options lead to the same place.',
    '5. Is it forced? Does the dilemma rest on a scarcity, rule or coincidence invented in this chapter just to create a choice?',
    '6. Does every option answer the question that is asked, using only what the chapter shows?',
    'Also read the three panels themselves as a stranger who sees only the pictures, captions and lines of this chapter. Flag it when a danger that is close in one panel is missing or ignored in the next without the page saying where it went; when someone reacts in a way that makes no sense for what the pictures show (calm, idle or fussing with clothes beside something that can kill them) and no caption gives the reason; or when you cannot tell where people and threats are relative to each other.',    'Be concrete and brief. Reply with one JSON object only: { "verdict": "ok" or "redo", "problems": [ up to 4 short sentences, each naming the flaw and the common-sense reason ], "better": "one sentence suggesting what these people would really be torn about here, or empty" }. Say "redo" only for flaws a normal reader would notice; small quibbles are "ok".',
  ].join('\n')) + space;
  const user = [
    `WORLD: ${story.world.slice(0, 3).join(' ')}`,
    story.rules?.length ? `RULES OF THIS WORLD: ${story.rules.join(' ')}` : '',
    story.objective ? `WHAT THE HEROES ARE AFTER: ${story.objective}` : '',
    story.marks?.length ? `STILL TRUE FROM EARLIER CHAPTERS:\n${story.marks.map(mark => `- ${mark.text}`).join('\n')}` : '',
    level ? levelBrief(level) : '',
    `THE CHAPTER, "${script.title}":\n${script.panels.map((panel, index) => `Panel ${index + 1}. Picture: ${panel.picture}${level && panel.stage ? `\nStaging: ${stageLine(level, panel.stage)}` : ''}${panel.caption ? `\nCaption: ${panel.caption}` : ''}${panel.lines.map(line => `\n${line.speaker}: ${line.text}`).join('')}`).join('\n')}`,
    ...(script.questions?.length
      ? [`THE THREE QUESTIONS ABOUT WHAT HAPPENS NEXT:\n${script.questions.map((ask, index) => `${index + 1}. ${ask.about}\n${ask.options.map(option => `   - ${option.label}`).join('\n')}`).join('\n')}`]
      : [`THE DILEMMA: ${script.dilemma}`, `THE OPTIONS:\n${script.options.map((option, index) => `${index + 1}. ${option.label}: ${option.detail}`).join('\n')}`]),
  ].filter(Boolean).join('\n\n');
  try {
    const reply = await chatJson({ system, user, maxTokens: 4000, temperature: 0.2, reasoning: 'low', step: 'check' });
    const problems = (Array.isArray(reply.value?.problems) ? reply.value.problems : []).map(item => text(item, 300)).filter(Boolean).slice(0, 4);
    const redo = String(reply.value?.verdict).toLowerCase().includes('redo') && problems.length > 0;
    markCall(reply.span, redo ? { verdict: 'redo', why: 'The sceptical reader found flaws a normal reader would notice, so the narrator is sent back once with them.' } : { verdict: 'passed', why: 'The vote holds up; the script goes on to the painter.' });
    return { cost: reply.cost, problems: redo ? problems : [], better: redo ? text(reply.value?.better, 300) : '' };
  } catch {
    return { cost: 0, problems: [], better: '' };
  }
}

// Before a chapter is written, its course is decided in two cheap steps, so that what happens
// is what would plausibly happen and not what is convenient or dramatic: the narrator sketches
// three different courses, and a judge (config.judgeModel, cold and literal) picks the most
// realistic one and says what it still gets wrong. A failure here never blocks the chapter.
async function planCourse(situation) {
  let cost = 0;
  try {
    const drafts = await chatJson({
      step: 'plan', maxTokens: 3000, temperature: 1, reasoning: 'low',
      system: [
        'You plan one chapter of a comic before it is written. From the situation below, propose 3 genuinely different courses the chapter could take.',
        'Each course is 2 to 4 plain sentences: what happens, in order; what the people do about their problems using what they actually have and know; and what it costs or changes. The given events and fortune are fixed and happen in every course. Everything else is open: differ in how people react, what goes wrong or right, and where the chapter stops.',
        'No dialogue, no panels, no fine writing. Reply with one JSON object only: { "courses": [ { "summary": "..." }, { "summary": "..." }, { "summary": "..." } ] }',
      ].join('\n'),
      user: situation,
    });
    cost += drafts.cost;
    const courses = (Array.isArray(drafts.value?.courses) ? drafts.value.courses : []).map(item => text(item?.summary ?? item, 700)).filter(Boolean).slice(0, 4);
    markCall(drafts.span, courses.length < 2 ? { verdict: 'rejected', why: 'Fewer than two usable courses came back, so the narrator writes without a plan.' } : { verdict: 'accepted', why: `${courses.length} courses go to the judge of realism.` });
    if (courses.length < 2) return { cost, course: null };
    const verdict = await chatJson({
      step: 'judge', maxTokens: 2000, temperature: 0.1, reasoning: 'low',
      system: [
        'You are the judge of realism for a story. Several possible courses for the next chapter are listed after the situation. Choose the one that would most plausibly happen.',
        'Work from the state of the world given in the situation (hour, weather and temperature, place, supplies, unseen forces, each person\'s condition): the right course is the one those conditions would actually produce. A course in which little happens, or in which something happens that nobody caused, can be the most realistic one. Think like a practical adult who knows how the physical world works: how long things really take (cold, hunger, travel, healing, freezing, fire), what these people carry and know, the obvious remedies anyone would try first (gloves, pockets, shelter, sharing warmth, asking, waiting, walking round), and how people really react to fear, pain and each other.',
        'Prefer the course in which people act sensibly with what they have and the consequences are proportionate. Mark down a course where someone forgets the obvious, where harm or rescue arrives faster or slower than it could, where a problem exists only because nobody did the simple thing, or where something happens only because the plot wants it. Realistic does not mean safe or kind: bad outcomes are welcome when they are earned.',
        'The given events and fortune are fixed, even when unlikely; do not judge those, judge everything around them.',
        'Reply with one JSON object only: { "pick": the number of the chosen course, "why": "one sentence", "fixes": [ up to 3 short corrections the chosen course still needs to be believable, or empty ] }',
      ].join('\n'),
      user: `${situation}\n\nTHE POSSIBLE COURSES:\n${courses.map((course, index) => `${index + 1}. ${course}`).join('\n')}`,
    });
    cost += verdict.cost;
    const pick = Number(verdict.value?.pick);
    if (!Number.isInteger(pick) || pick < 1 || pick > courses.length) { markCall(verdict.span, { verdict: 'rejected', why: 'The judge named no course on the list, so the narrator writes without a plan.' }); return { cost, course: null }; }
    markCall(verdict.span, { verdict: 'accepted', why: `Course ${pick} was chosen; the narrator must follow it.` });
    return { cost, course: courses[pick - 1], pick, courses, why: text(verdict.value?.why, 300), fixes: (Array.isArray(verdict.value?.fixes) ? verdict.value.fixes : []).map(item => text(item, 240)).filter(Boolean).slice(0, 3) };
  } catch {
    return { cost, course: null };
  }
}

// The founding vote's answer about physics, if the story has one (e.g. "Cartoon and bouncy").
const physicsOf = story => text(story.premise?.find(item => /physics/i.test(item.title || ''))?.label, 60);

// The level designer: one cheap call per chapter, after its course is known. It keeps the floor
// plan in use when the chapter stays put, takes out an earlier one when the heroes return to a
// place, or draws a new one. A new plan is checked in code (rooms that overlap, doors between
// rooms that do not touch, rooms nobody can reach) and sent back once. A failure never blocks
// the chapter: it is then written and painted without a plan, as chapters were before.
async function designLevel(story, chapter, course, scene) {
  const levels = story.levels || {};
  const snapshot = level => ({ ...level, marks: (level.marks || []).filter(mark => mark.n < chapter.n) });
  const current = scene && levels[scene.level] ? snapshot(levels[scene.level]) : null;
  const previous = loadChapter(SID(), chapter.n - 1);
  const heroes = story.cast.map(member => member.name);
  // Who was on their way off the plan: the last way each person was heading for in the last
  // chapter on this plan, while they had not turned elsewhere since.
  const headings = new Map();
  if (current && previous?.level?.id === current.id) for (const panel of previous.script?.panels || []) for (const one of panel.stage?.who || []) if (one.heading) headings.set(one.name, one.heading);
  const leaving = current ? leavingOf(current, (scene?.who || []).map(one => ({ ...one, heading: one.heading || headings.get(one.name) || '' }))) : [];
  const prompt = designerPrompt({
    world: story.world, place: story.state?.place || '', heroes, chapterN: chapter.n, current, start: scene?.who || null, leaving,
    known: Object.values(levels).filter(level => level.id !== current?.id),
    earlier: previous?.script ? previous.script.panels.map((panel, index) => `${index + 1}. ${panel.picture}${panel.caption ? ` Caption: ${panel.caption}` : ''}${panel.lines.map(line => ` ${line.speaker}: ${line.text}`).join('')}`).join('\n') : '',
    note: [story.nextNote, chapter.directorNote].filter(Boolean).join(' '),
    course: course || (chapter.chosen ? (chapter.chosen.picks?.length ? chapter.chosen.picks.map(pick => pick.label).join(' ') : chapter.chosen.label) : story.opening),
  });
  let cost = 0, complaint = '';
  for (let round = 0; round < 2; round += 1) {
    let reply;
    try {
      reply = await chatJson({ step: 'level', system: prompt.system, user: complaint ? `${prompt.user}\n\nYour previous plan was rejected: ${complaint}. Send the full corrected JSON.` : prompt.user, maxTokens: 6000, temperature: 0.3, reasoning: 'low', tag: { round: round + 1 } });
    } catch { break; }
    cost += reply.cost;
    const use = slug(reply.value?.use);
    let level = null, made = false;
    if (use && levels[use] && !reply.value?.level?.areas?.length) level = use === current?.id ? current : snapshot(levels[use]);
    else {
      let id = slug(reply.value?.level?.name) || 'place';
      if (levels[id]) { const base = id.slice(0, 24); let k = 2; while (levels[`${base}-${k}`]) k += 1; id = `${base}-${k}`; }
      const drawn = cleanLevel(reply.value?.level, id);
      if (drawn.problems.length) {
        complaint = drawn.problems.slice(0, 6).join('; ');
        markCall(reply.span, { verdict: 'rejected', why: `The check in code refused the plan: ${complaint}` });
        continue;
      }
      level = { ...drawn.level, madeIn: chapter.n };
      made = true;
    }
    // A move to another plan joins the two plans at the way the heroes went through, both ways,
    // so the world grows as a map of linked places and a later chapter can walk back.
    let link = null;
    if (current && level.id !== current.id) {
      const offCurrent = id => current.exits.find(exit => exit.id === id && !exit.b);
      const from = offCurrent(slug(reply.value?.arrive?.from)) || leaving[0]?.exit || null;
      const entrance = level.exits.find(exit => exit.id === slug(reply.value?.arrive?.entrance) && !exit.b) || (level.exits.filter(exit => !exit.b && exit.passable).length === 1 ? level.exits.find(exit => !exit.b && exit.passable) : null);
      if (made && !entrance) {
        complaint = `the heroes come here from the plan "${current.id}", so the new plan needs a way off it ("b": null) that they arrive by, named in "arrive.entrance"`;
        markCall(reply.span, { verdict: 'rejected', why: `The check in code refused the plan: ${complaint}` });
        continue;
      }
      if (from && entrance) {
        level = { ...level, exits: level.exits.map(exit => (exit.id === entrance.id ? { ...exit, leads: current.id, leadsIn: chapter.n } : exit)) };
        link = { n: chapter.n, from: { level: current.id, exit: from.id }, to: { level: level.id, exit: entrance.id } };
      }
    }
    // Where the chapter begins: on a plan that stays in use, where the last chapter left everyone.
    const said = (Array.isArray(reply.value?.start) ? reply.value.start : []).map(one => ({ name: text(one?.name, 50), area: slug(one?.area), spot: cleanSpot(one?.spot) })).filter(one => one.name && level.areas.some(area => area.id === one.area)).slice(0, 10);
    const start = !made && scene && level.id === scene.level ? scene.who : said;
    markCall(reply.span, { verdict: 'accepted', why: made ? `A new floor plan, "${level.name}": ${level.areas.length} areas and ${level.exits.length} ways through. The writer must move people through its doors, and the painter gets every panel's positions from it.` : `The chapter stays on the plan "${level.name}", so everyone starts where they stood.` });
    if (link) traceNote('The plans are joined', `"${link.from.exit}" on "${link.from.level}" now leads to "${link.to.exit}" on "${link.to.level}", and back.`, link, 'level');
    return { level, start, made, cost, link };
  }
  traceNote('No floor plan for this chapter', complaint ? `The level designer's plan did not pass the check twice (${complaint}), so the chapter is written and painted without one.` : 'The level designer did not answer, so the chapter is written and painted without a floor plan.', null, 'plan');
  return { level: null, start: [], made: false, cost };
}

// The shot checker (Lorentz, 2026-12-11: "an adversarial agent which questions the director's idea
// if it's not possible to do"). Before anything is painted, it holds each panel's picture text and
// must-show list against what that panel's camera really sees on the plan (worked out in code),
// and rewrites only the lines the camera cannot deliver. The plan and the camera win; the story
// beat stays. Chapter 5, panel 1 asked for "the alley opening behind them" from a camera standing
// in the alley, and the painter moved the camera to obey. Fixes the script in place; returns the cost.
// Lorentz on chapter 6 of "Gnome Alone on Ice": "quite a few illogical actions". Riders charged
// at nobody in particular and were "blinded" so they could miss; Marisol shouted at Trundle to get
// into an alley the reader never saw; the gnome left Trundle's hatch and Trundle crossed the street
// between panels with nothing said. The sceptical reader mostly tests the vote, and staging fixes
// can use up the narrator's tries, so one more adversarial read asks "would anyone do this?" of the
// finished script and rewrites only words (caption, lines, picture, must), never where people stand.
// It runs before the shot checker, so the camera has the last word on what the picture says.
async function checkLogic(story, chapter, script, level) {
  const before = chapter.n > 1 ? loadChapter(SID(), chapter.n - 1)?.script : null;
  const picks = chapter.chosen?.picks?.length ? chapter.chosen.picks.map(pick => pick.label) : chapter.chosen?.label ? [chapter.chosen.label] : [];
  let reply;
  try {
    reply = await chatJson({
      step: 'logic', temperature: 0, maxTokens: 6000, reasoning: 'low',
      system: [
        'You are the logic editor of a comic. You did not write this chapter and you are hard to please. Read the three panels in order, as a stranger who sees only the pictures, captions and spoken lines, and ask of every action: would anyone really do this, here, for this reason? Your job is adversarial: find what a sharp reader would call illogical, and fix the words before anything is painted.',
        'Flag it when:',
        '- someone acts with no reason the page gives or that is plain from the pictures (a chase with no visible aim, a charge at nobody, an order with no cause);',
        '- someone ignores what is plainly in front of them (riders who do not notice a large robot or a person beside their path, a guard who does not look at a shout);',
        '- a convenience makes a danger miss or go away (suddenly blinded, slipping, looking away) and nothing shown causes it;',
        '- a person or thing changes place, holder or state between panels and neither picture nor words show or say how (an object hidden in one panel is in someone\'s hands in the next; someone far away is suddenly beside them);',
        '- the words disagree with the staging (who is near or far, "both" when one of them is far off, "beside" when they are metres apart);',
        '- someone speaks of a place, thing or person the reader has not been shown or told about, or gives an order that cannot be understood from the page;',
        '- something meant to stay hidden or secret is shown openly with no reason, or a hero does the very thing that would give it away;',
        '- the chapter contradicts what was true at its start.',
        'The given events and fortune are fixed and must still happen; do not remove them. Fix around them: give the reason, show the step between, make the words match the positions.',
        'Fix with the fewest words: rewrite a panel\'s caption (under 160 characters), its spoken lines (same speakers; under 120 characters each), its picture (under 500 characters) or its must list (2 to 5 items, each under 160 characters). Never move anyone: the STAGING given with each panel is fixed. Leave a panel that holds up alone. Only flag what a careful reader would notice; do not invent problems.',
        'Reply with one JSON object only: { "panels": [ { "n": 1, "problems": [ "short description" ], "caption": "rewritten, or empty when unchanged", "lines": [ { "speaker": "...", "text": "..." } ] or null when unchanged, "picture": "rewritten, or empty", "must": [ "..." ] or null } ] }',
      ].join('\n'),
      user: [
        before?.recap ? `THE CHAPTER BEFORE, IN SHORT: ${before.recap}` : '',
        story.state ? `TRUE AT THE START OF THIS CHAPTER: ${[story.state.place, story.state.supplies, story.state.forces, ...(story.state.people || []).map(one => `${one.name}: ${one.condition}`)].filter(Boolean).join(' / ')}` : '',
        story.marks?.length ? `STILL TRUE FROM EARLIER CHAPTERS:\n${story.marks.slice(-8).map(mark => `- ${mark.text}`).join('\n')}` : '',
        picks.length ? `WHAT MUST HAPPEN IN THIS CHAPTER (fixed):\n${picks.map(pick => `- ${pick}`).join('\n')}` : '',
        `THE CHAPTER, "${script.title}":`,
        ...script.panels.map((panel, index) => [`PANEL ${index + 1}`, level && panel.stage ? `STAGING (fixed): ${stageLine(level, panel.stage)}` : '', `picture: ${panel.picture}`, `caption: ${panel.caption || '(none)'}`, ...panel.lines.map(line => `${line.speaker}: ${line.text}`), `must:\n${(panel.must || []).map(item => `- ${item}`).join('\n') || '- (none)'}`].filter(Boolean).join('\n')),
      ].filter(Boolean).join('\n\n'),
    });
  } catch (error) {
    traceNote('Logic check skipped', `The logic editor did not answer (${String(error.message || error).slice(0, 200)}), so the panels go on as written.`, null, 'write');
    return 0;
  }
  const fixes = [];
  for (const item of Array.isArray(reply.value?.panels) ? reply.value.panels : []) {
    const panel = script.panels[Number(item?.n) - 1];
    if (!panel) continue;
    const problems = (Array.isArray(item.problems) ? item.problems : []).map(line => text(line, 240)).filter(Boolean).slice(0, 6);
    if (!problems.length) continue;
    const was = { caption: panel.caption, lines: panel.lines, picture: panel.picture, must: panel.must };
    const caption = text(item.caption, 200), picture = text(item.picture, 500);
    const must = Array.isArray(item.must) ? item.must.map(line => text(line, 160)).filter(Boolean).slice(0, 5) : null;
    // Spoken lines keep their speakers, so a fix never puts words in the mouth of someone who is not there.
    const speakers = new Set(panel.lines.map(line => line.speaker));
    const lines = Array.isArray(item.lines) ? item.lines.map(line => ({ speaker: text(line?.speaker, 80), text: text(line?.text, 160) })).filter(line => line.text && speakers.has(line.speaker)) : null;
    if (caption.length >= 10) panel.caption = caption;
    if (picture.length >= 15) panel.picture = picture;
    if (must?.length >= 2) panel.must = must;
    if (lines && lines.length === panel.lines.length) panel.lines = lines;
    const changed = Object.fromEntries(Object.keys(was).filter(key => JSON.stringify(was[key]) !== JSON.stringify(panel[key])).map(key => [key, { before: was[key], after: panel[key] }]));
    fixes.push({ panel: Number(item.n), problems, ...changed });
  }
  markCall(reply.span, fixes.length ? { verdict: 'fixed', why: `The logic editor found ${fixes.reduce((sum, fix) => sum + fix.problems.length, 0)} thing(s) a reader would call illogical and rewrote those lines: ${fixes.flatMap(fix => fix.problems.map(problem => `panel ${fix.panel}: ${problem}`)).join(' ').slice(0, 600)}` } : { verdict: 'clean', why: 'Every action in the chapter has a reason, and nothing moves between panels unexplained.' });
  if (fixes.length) traceNote('Logic check: illogical actions were rewritten', 'An adversarial reader asked of every action "would anyone do this?" (reasons, reactions, convenient luck, things that move between panels unexplained, words that disagree with the staging) and rewrote the words; nobody was moved.', { fixes }, 'write');
  return reply.cost;
}

async function checkShots(script, level) {
  const panels = script.panels.map((panel, index) => ({ n: index + 1, size: panel.shot.size, picture: panel.picture, must: panel.must || [], facts: cameraFacts(level, panel.stage, panel.shot.size) }));
  let reply;
  try {
    reply = await chatJson({
      step: 'shot', temperature: 0, maxTokens: 5000, reasoning: 'low',
      system: [
        'You are the shot checker of a comic. A painter will paint each panel from its "picture" text and its "must" list, with the camera exactly where the floor plan puts it. Your job is adversarial: find every statement the camera cannot deliver, and fix it before anything is painted.',
        'For each panel you get CAMERA FACTS, worked out from the floor plan in code. They are true and cannot change. A statement contradicts them when it:',
        '- shows someone or something listed as NOT in view, or behind the camera;',
        '- puts the camera\'s own place "behind" or "in the background of" the people (the camera stands in it, so it is behind the camera);',
        '- swaps left and right, or near and far, against the facts, or puts people much closer together or further apart than the metres say;',
        '- needs a face (a smile, a wave, a wince, a word) from someone who has their back to the camera;',
        '- says the camera is somewhere else or looks another way;',
        '- names a door, window, building or landmark the facts do not have in view.',
        'For a panel with contradictions, rewrite its "picture" and/or "must" so they agree with the facts while keeping the same moment, the same people and the same actions; say how it really looks from this camera instead (for example, "they step out of the alley mouth into the street ahead of the camera"). Keep the picture under 500 characters and each must item under 160, with 2 to 5 items. Leave a panel without contradictions alone.',
        'Reply with one JSON object only: { "panels": [ { "n": 1, "problems": [ "short description" ], "picture": "rewritten text, or empty when unchanged", "must": [ "rewritten list" ] or null when unchanged } ] }',
      ].join('\n'),
      user: panels.map(panel => `PANEL ${panel.n}\nCAMERA FACTS:\n${panel.facts.map(line => `- ${line}`).join('\n')}\npicture: ${panel.picture}\nmust:\n${panel.must.map(item => `- ${item}`).join('\n') || '- (none)'}`).join('\n\n'),
    });
  } catch (error) {
    traceNote('Shot check skipped', `The shot checker did not answer (${String(error.message || error).slice(0, 200)}), so the panels are painted as written.`, null, 'write');
    return 0;
  }
  const fixes = [];
  for (const item of Array.isArray(reply.value?.panels) ? reply.value.panels : []) {
    const panel = script.panels[Number(item?.n) - 1];
    if (!panel) continue;
    const problems = (Array.isArray(item.problems) ? item.problems : []).map(line => text(line, 200)).filter(Boolean).slice(0, 6);
    if (!problems.length) continue;
    const picture = text(item.picture, 500), must = Array.isArray(item.must) ? item.must.map(line => text(line, 160)).filter(Boolean).slice(0, 5) : null;
    const before = { picture: panel.picture, must: panel.must };
    if (picture.length >= 15) panel.picture = picture;
    if (must?.length >= 2) panel.must = must;
    fixes.push({ panel: Number(item.n), problems, ...(panel.picture !== before.picture ? { picture: { before: before.picture, after: panel.picture } } : {}), ...(panel.must !== before.must ? { must: { before: before.must, after: panel.must } } : {}) });
  }
  markCall(reply.span, fixes.length ? { verdict: 'fixed', why: `The shot checker found what the camera cannot show in ${fixes.length} panel(s) and rewrote those lines: ${fixes.flatMap(fix => fix.problems.map(problem => `panel ${fix.panel}: ${problem}`)).join(' ').slice(0, 600)}` } : { verdict: 'clean', why: 'Every panel\'s text agrees with what its camera sees on the plan.' });
  if (fixes.length) traceNote('Shot check: lines the camera could not show were rewritten', 'Each panel\'s picture and must-show list were held against what its camera sees on the floor plan; these lines did not agree and were rewritten to match the plan.', { fixes }, 'write');
  return reply.cost;
}

async function writeScript(story, chapter) {
  const prompt = narratorPrompt(story, chapter);
  const { last, note, tempo, asking, layout } = prompt;
  const scene = sceneBefore(story, chapter);
  const inUse = scene && story.levels?.[scene.level] ? story.levels[scene.level] : null;
  traceNote('Set by code before writing', 'The tempo and the page layout are not the narrator\'s choice: code picks them from the chapters before, so quiet chapters follow peaks and pages do not all look alike.', { tempo, layout: LAYOUTS[layout], pollStyle: asking ? 'three questions' : 'one decision', lastChapter: last, ...(note || chapter.directorNote ? { directorNote: [note, chapter.directorNote].filter(Boolean).join(' / ') } : {}) }, 'plan');
  // The planner and the judge see the plan in use, so the course they choose fits the place.
  const plan = await planCourse(inUse ? `${prompt.user}\n\n${levelBrief(inUse, { start: scene.who, before: chapter.n })}` : prompt.user);
  const designed = await designLevel(story, chapter, plan.course, scene);
  const level = designed.level;
  const system = level ? `${prompt.system}\n${STAGING_RULES}` : prompt.system;
  const situation = level ? `${prompt.user}\n\n${levelBrief(level, { start: designed.start })}` : prompt.user;
  const user = plan.course
    ? `${situation}\n\nTHE COURSE OF THIS CHAPTER. A judge of realism compared several ways this chapter could go and chose this one as what would most plausibly happen. Follow it:\n${plan.course}${plan.fixes.length ? `\nThe judge's corrections, which you must also respect:\n${plan.fixes.map(fix => `- ${fix}`).join('\n')}` : ''}`
    : situation;
  let cost = plan.cost + designed.cost, complaint = '';
  const checks = [];
  const known = `${story.title} ${story.cast.map(c => c.name).join(' ')}`;
  for (let round = 0; round < 3; round += 1) {
    const reply = await chatJson({ system, user: complaint ? `${user}\n\nYour previous reply was rejected: ${complaint}. Send the full corrected JSON.` : user , reasoning: 'low', tag: { round: round + 1, ...(complaint ? { why: complaint.slice(0, 300) } : {}) } });
    cost += reply.cost;
    let checked = false;
    try {
      // The last round only has to be well-formed, so a fussy check never stalls the story.
      const script = validateScript(reply.value, { last, strict: round < 2, known, tempo, asking, layout, cast: story.cast.map(c => c.name), level, start: designed.start });
      // One sceptical read per chapter: it may send the narrator back once.
      if (!last && !checks.length) {
        const check = await critique(story, script, level);
        cost += check.cost;
        checks.push({ round: round + 1, problems: check.problems });
        checked = true;
        if (check.problems.length) throw new Error(`a sceptical reader says the vote does not hold up: ${check.problems.join(' ')}${check.better ? ` A truer dilemma might be: ${check.better}` : ''} Rewrite the chapter's last panel, the dilemma and the options so that the choice survives common sense; change earlier panels too if the dilemma needs a different set-up`);
      }
      markCall(reply.span, { verdict: 'accepted', why: round < 2 ? 'The script passed every check in code, and the sceptical reader did not send it back.' : 'Third try: the script only had to be well-formed, so the story does not stall.' });
      if (level) traceNote('Staging checked against the floor plan', script.panels.every(panel => panel.stage) ? 'Every panel has a camera and a position for everyone, and nobody moves further than one doorway between panels. The painter gets each panel\'s positions worked out from the plan.' : 'A panel has no usable staging, so it is painted from its description alone.', { plan: level.id, panels: script.panels.map(panel => stageLine(level, panel.stage)), changes: script.changes || [] }, 'write');
      cost += await checkLogic(story, chapter, script, level);
      if (level) cost += await checkShots(script, level);
      return { script, cost, model: reply.model, note, checks, level, levelLink: designed.link || null, sceneStart: scene || null, plan: plan.course ? { courses: plan.courses, pick: plan.pick, why: plan.why, fixes: plan.fixes } : null };
    } catch (error) {
      complaint = error.message;
      markCall(reply.span, { verdict: 'rejected', why: checked ? `Sent back: ${complaint}` : `The check in code refused it: ${complaint}` });
    }
  }
  throw new Error(complaint);
}

// The lean pipeline's writer (v2, server/lean.mjs): course (one cheap call), floor plan, narrator
// (two tries at most; the second only has to be well-formed), then one editor that fixes words in
// place. No sceptic round trip, no separate logic or shot checks.
async function writeLean(story, chapter) {
  const prompt = narratorPrompt(story, chapter);
  const { last, note, tempo, asking, layout } = prompt;
  const scene = sceneBefore(story, chapter);
  const inUse = scene && story.levels?.[scene.level] ? story.levels[scene.level] : null;
  traceNote('Lean pipeline', 'This chapter is made by the lean pipeline: one course call, the floor plan, the narrator, one editor, then paint, a cheap picture check and at most one edit per panel.', { tempo, layout: LAYOUTS[layout], pollStyle: asking ? 'three questions' : 'one decision', lastChapter: last, ...(note || chapter.directorNote ? { directorNote: [note, chapter.directorNote].filter(Boolean).join(' / ') } : {}) }, 'plan');
  let cost = 0;
  let plan = null;
  try {
    const asked = coursePrompt(inUse ? `${prompt.user}\n\n${levelBrief(inUse, { start: scene.who, before: chapter.n })}` : prompt.user);
    const reply = await chatJson({ step: 'plan', ...asked, maxTokens: 3000, temperature: 0.8, model: modelOf('plan').from === 'story' ? modelOf('plan').id : CHEAP_MODEL });
    cost += reply.cost;
    plan = cleanCourse(reply.value);
    markCall(reply.span, plan ? { verdict: 'accepted', why: `Course ${plan.pick} of ${plan.courses.length} chosen: ${plan.why}` } : { verdict: 'rejected', why: 'No usable course came back, so the narrator writes without one.' });
  } catch {}
  const designed = await designLevel(story, chapter, plan?.course, scene);
  cost += designed.cost;
  const level = designed.level;
  const system = level ? `${prompt.system}\n${STAGING_RULES}` : prompt.system;
  const situation = level ? `${prompt.user}\n\n${levelBrief(level, { start: designed.start })}` : prompt.user;
  const user = plan?.course
    ? `${situation}\n\nTHE COURSE OF THIS CHAPTER, chosen as what would most plausibly happen. Follow it:\n${plan.course}${plan.fixes.length ? `\nAlso respect:\n${plan.fixes.map(fix => `- ${fix}`).join('\n')}` : ''}`
    : situation;
  const known = `${story.title} ${story.cast.map(c => c.name).join(' ')}`;
  let complaint = '';
  for (let round = 0; round < 2; round += 1) {
    const reply = await chatJson({ system, user: complaint ? `${user}\n\nYour previous reply was rejected: ${complaint}. Send the full corrected JSON.` : user, reasoning: 'low', tag: { round: round + 1, lean: true, ...(complaint ? { why: complaint.slice(0, 300) } : {}) } });
    cost += reply.cost;
    let script;
    try {
      script = validateScript(reply.value, { last, strict: round === 0, known, tempo, asking, layout, cast: story.cast.map(c => c.name), level, start: designed.start });
    } catch (error) {
      complaint = error.message;
      markCall(reply.span, { verdict: 'rejected', why: `The check in code refused it: ${complaint}` });
      continue;
    }
    markCall(reply.span, { verdict: 'accepted', why: round === 0 ? 'The script passed every check in code.' : 'Second try: the script only had to be well-formed; the editor fixes the rest.' });
    if (level) traceNote('Staging checked against the floor plan', script.panels.every(panel => panel.stage) ? 'Every panel has a camera and a position for everyone.' : 'A panel has no usable staging, so it is painted from its description alone.', { plan: level.id, panels: script.panels.map(panel => stageLine(level, panel.stage)), changes: script.changes || [] }, 'write');
    cost += await editLean(story, chapter, script, level);
    if (pipelineOf(story) === 'v3') cost += await studioWrite(story, chapter, script, level);
    return { script, cost, model: reply.model, note, checks: [], level, levelLink: designed.link || null, sceneStart: scene || null, plan: plan?.course ? { courses: plan.courses, pick: plan.pick, why: plan.why, fixes: plan.fixes } : null };
  }
  throw new Error(complaint);
}

async function editLean(story, chapter, script, level) {
  const before = chapter.n > 1 ? loadChapter(SID(), chapter.n - 1)?.script : null;
  const picks = chapter.chosen?.picks?.length ? chapter.chosen.picks.map(pick => pick.label) : chapter.chosen?.label ? [chapter.chosen.label] : [];
  const state = story.state ? [story.state.place, story.state.supplies, story.state.forces, ...(story.state.people || []).map(one => `${one.name}: ${one.condition}`)].filter(Boolean).join(' / ') : '';
  const panels = script.panels.map((panel, index) => {
    const size = cleanShot(panel.shot, index).size;
    return { n: index + 1, size, picture: panel.picture, caption: panel.caption, lines: panel.lines, must: panel.must || [], staging: level && panel.stage ? stageLine(level, panel.stage) : '', facts: level && panel.stage ? cameraFacts(level, panel.stage, size) : [] };
  });
  const asked = editorPrompt({ before: before?.recap || '', state, marks: (story.marks || []).slice(-8).map(mark => mark.text), picks, script, panels });
  let reply;
  try {
    reply = await chatJson({ step: 'check', ...asked, temperature: 0, maxTokens: 6000, reasoning: 'low', tag: { lean: true } });
  } catch (error) {
    for (const panel of script.panels) if (panel.must?.length > 3) panel.must = panel.must.slice(0, 3);
    traceNote('Editor skipped', `The editor did not answer (${String(error.message || error).slice(0, 200)}), so the panels go on as written.`, null, 'write');
    return 0;
  }
  const fixes = applyEdits(script, reply.value);
  const problems = fixes.flatMap(fix => (fix.problems || []).map(problem => `panel ${fix.panel}: ${problem}`));
  markCall(reply.span, problems.length ? { verdict: 'fixed', why: `The editor fixed ${problems.length} thing(s): ${problems.join(' ').slice(0, 600)}` } : { verdict: 'clean', why: 'The editor found nothing a reader would trip on; it only set each panel\'s must list.' });
  if (fixes.length) traceNote('Editor: what changed', 'One read for logic, danger, camera and the vote; words were fixed in place and nobody was moved.', { fixes }, 'write');
  return reply.cost;
}

// ---- reader API --------------------------------------------------------------------------

// A reader is a cookie, and cookies are free: without a second check, clearing them buys another
// vote. So each poll also counts the readers per network address and stops at a few
// (config.votesPerAddress). The address is hashed with the story's secret seed, with IPv6
// cut to its /64 (one home network), and only the hash is kept.
function addressMark(story, address) {
  let key = String(address || 'unknown').trim().toLowerCase().replace(/^::ffff:(?=\d+\.)/, '');
  if (key.includes(':')) {
    const [head, tail = ''] = key.split('::');
    const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
    const groups = key.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
    key = groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, '')).join(':');
  }
  return createHash('sha256').update(`${story.seed}:address:${key}`).digest('hex').slice(0, 32);
}
function admit(story, key, reader, address) {
  if (address == null) return; // callers inside the server (tests, tools) pass no address
  if (!admitVoter(SID(), key, addressMark(story, address), reader, config.votesPerAddress)) {
    throw Object.assign(new Error('Too many votes have come from your network for this poll. Yours may already be among them.'), { status: 429 });
  }
}

export function vote(reader, n, option, label, address = null, question = undefined) {
  const story = loadStory(SID());
  const chapter = story && loadChapter(SID(), story.current);
  const refuse = message => Object.assign(new Error(message), { status: 409 });
  if (typeof n !== 'number' || typeof option !== 'number') throw Object.assign(new Error('Send the chapter and option as numbers.'), { status: 400 });
  if (!chapter || chapter.n !== n || chapter.state !== 'open') throw refuse('This poll is closed.');
  const asks = asksOf(chapter);
  if (asks) {
    const ask = Number.isInteger(question) ? asks[question] : null;
    if (!ask || !Number.isInteger(option) || option < 0 || option >= ask.options.length) throw Object.assign(new Error('Unknown question or option.'), { status: 400 });
    if (label !== undefined && label !== ask.options[option].label) throw refuse('The options changed. Have another look and vote again.');
    if (now() >= Date.parse(chapter.closesAt)) {
      if (asks.some((item, index) => tally(SID(), askKey(n, index), item.options.length).some(count => count > 0))) throw refuse('This poll has just closed.');
      chapter.closesAt = iso(now() + story.pollMinutes * 60_000);
      chapter.extended = (chapter.extended || 0) + 1;
      saveChapter(SID(), chapter);
    }
    admit(story, n, reader, address);
    castVote(SID(), askKey(n, question), reader, option);
    tallyCache.delete(askKey(n, question));
    return;
  }
  if (!Number.isInteger(option) || option < 0 || option >= chapter.script.options.length) throw Object.assign(new Error('Unknown option.'), { status: 400 });
  // The page sends the wording it showed. If the director changed that option meanwhile (or the
  // story restarted), the vote is refused rather than counted for words the reader never saw.
  if (label !== undefined && label !== chapter.script.options[option].label) throw refuse('The options changed. Have another look and vote again.');
  if (now() >= Date.parse(chapter.closesAt)) {
    // Past the deadline with votes in: the tick is about to tally, so no vote may land now.
    // Past it with no votes at all: the poll would only be extended, so extend it here and let this vote in.
    if (tally(SID(), n, chapter.script.options.length).some(count => count > 0)) throw refuse('This poll has just closed.');
    chapter.closesAt = iso(now() + story.pollMinutes * 60_000);
    chapter.extended = (chapter.extended || 0) + 1;
    saveChapter(SID(), chapter);
  }
  admit(story, n, reader, address);
  castVote(SID(), n, reader, option);
  tallyCache.delete(n);
}

// ---- super votes ---------------------------------------------------------------------------
// A signed-in reader can add votes from their balance to an option of the open poll
// (server/support.mjs keeps the balance). They count like any other votes, are shown on the
// option, and carry no name.
// `superTarget` checks, before any money moves, that the option exists in the open poll and
// says what the reader saw; `addSuperVote` counts a paid one, and answers false when the poll
// closed meanwhile (the payment is then given back).
function openPollFor(n, question, option) {
  const story = loadStory(SID());
  const chapter = story && loadChapter(SID(), story.current);
  if (!chapter || chapter.n !== n || chapter.state !== 'open' || now() >= Date.parse(chapter.closesAt)) return null;
  const asks = asksOf(chapter);
  const options = asks ? (Number.isInteger(question) ? asks[question]?.options : null) : (question == null ? chapter.script.options : null);
  if (!options || !Number.isInteger(option) || option < 0 || option >= options.length) return null;
  return { story, chapter, key: asks ? askKey(n, question) : n, label: options[option].label };
}
// Extra votes only back the option the reader voted for (Lorentz, 2026-12-11: design B).
export function superTarget(n, question, option, label, reader = null) {
  if (typeof n !== 'number' || typeof option !== 'number') throw Object.assign(new Error('Send the chapter and option as numbers.'), { status: 400 });
  const found = openPollFor(n, question ?? null, option);
  if (!found) throw Object.assign(new Error('This poll is closed.'), { status: 409 });
  if (label !== undefined && label !== found.label) throw Object.assign(new Error('The options changed. Have another look and try again.'), { status: 409 });
  if (!reader || readVote(SID(), found.key, reader) !== option) throw Object.assign(new Error('Vote for this option first. Extra votes back the option you picked.'), { status: 409 });
  return { story: storyKey(found.story), chapter: n, question: question ?? null, option, label: found.label, closesAt: found.chapter.closesAt };
}
export function addSuperVote(payment, target, votes) {
  const found = openPollFor(target.chapter, target.question, target.option);
  // The same poll, the same wording, the same story as when it was bought.
  if (!found || found.label !== target.label || storyKey(found.story) !== target.story) return false;
  castSuperVote(SID(), found.key, payment, target.option, votes);
  tallyCache.delete(found.key);
  return true;
}
// A payment that was refunded or disputed: its votes go, if the poll is still open.
export function dropSuperVote(payment, target) {
  const found = openPollFor(target.chapter, target.question, target.option);
  if (!found || storyKey(found.story) !== target.story) return false;
  removeSuperVote(SID(), found.key, payment);
  tallyCache.delete(found.key);
  return true;
}

// Closed polls whose winners have not been thanked yet (server/support.mjs gives each reader who
// voted for a winning option a couple of votes). Only the last few chapters are looked at.
export function unawardedWins() {
  const story = loadStory(SID());
  if (!story?.current) return [];
  const owed = [];
  for (let n = Math.max(1, story.current - 5); n <= story.current; n += 1) {
    const chapter = loadChapter(SID(), n);
    if (!chapter?.result || chapter.awarded || chapter.state !== 'closed') continue;
    const asks = asksOf(chapter), key = storyKey(story);
    const wins = asks
      ? asks.map((_, index) => ({ winner: chapter.result.winners?.[index], poll: askKey(n, index), ref: `${key}:${n}:q${index + 1}` }))
      : [{ winner: chapter.result.winner, poll: n, ref: `${key}:${n}` }];
    owed.push({ chapter: n, wins: wins.filter(win => Number.isInteger(win.winner)).map(win => ({ ref: win.ref, readers: votersFor(SID(), win.poll, win.winner) })) });
  }
  return owed;
}
export function markAwarded(n) {
  const chapter = loadChapter(SID(), n);
  if (chapter && !chapter.awarded) saveChapter(SID(), { ...chapter, awarded: iso() });
}

// The reader page asks for the tally on every refresh; counting means reading every vote file.
// Cache it for two seconds per chapter. Closing a poll always counts afresh.
const tallyCache = new Map();
function quickTally(n, size) {
  const hit = tallyCache.get(n);
  if (hit && hit.size === size && now() - hit.at < 2000) return hit.counts;
  const counts = tally(SID(), n, size);
  tallyCache.set(n, { counts, size, at: now() });
  return counts;
}

// What the reader gets per panel: its words, its picture and where the caption sits. The
// painter's description stays behind. (chapter.image is the single-picture format of the first live story.)
// For the page: the largest copy as src, every copy in srcset, and the size for layout.
function imageOf(chapter, index, id = SID()) {
  const image = chapter.images?.[index] || chapter.images?.[0] || chapter.image;
  if (!image) return null;
  // A panel borrowing panel 1's picture shows it in another shape: send the largest copy only,
  // or the browser would pick a small one and blow it up.
  const borrowed = !chapter.images?.[index] && index > 0;
  const variants = borrowed ? (image.variants || []).slice(-1) : image.variants || [];
  if (!variants.length) return { src: media(image, id), srcset: null, w: null, h: null };
  const largest = variants.at(-1);
  return { src: media(largest, id), srcset: variants.map(variant => `${media(variant, id)} ${variant.w}w`).join(', '), w: largest.w, h: largest.h };
}
// `keep` is what the page must not cover (faces) or should spare (figures, objects), as
// fractions of the picture; the page places the bubbles itself, at the size it shows them.
// A picture-book page shows only its own picture: a page without one never borrows page 1's.
const pageImage = (chapter, panel, index, id) => (chapter.script.novel && panel.page ? (chapter.images?.[index] ? imageOf(chapter, index, id) : null) : imageOf(chapter, index, id));
const withLayout = (chapter, id = SID()) => chapter.script.panels.map((panel, index) => ({
  shape: chapter.script.novel ? panel.shape || 'wide' : shapesOf(chapter.script)[index] || 'tall',
  ...(chapter.script.novel && panel.page ? { page: true, ...(panel.talk ? { talk: true, ...(panel.after ? { after: panel.after } : {}) } : {}), ...(chapter.script.atlas?.pages?.[index]?.here ? { at: chapter.script.atlas.pages[index].here, who: chapter.script.atlas.pages[index].who || [] } : {}) } : {}),
  ...(chapter.script.novel && panel.picture && !pageImage(chapter, panel, index, id) ? { placeholder: panel.picture } : {}),
  caption: panel.caption, lines: panel.lines, image: pageImage(chapter, panel, index, id),
  ground: chapter.visions?.[index]?.ground || null,
  ...(chapter.visions?.[index]?.water ? { water: chapter.visions[index].water } : {}),
  ...(chapter.script.novel && chapter.visions?.[index]?.faces?.length ? { faces: chapter.visions[index].faces } : {}),
  ...(chapter.script.novel && chapter.visions?.[index]?.details?.length ? { details: chapter.visions[index].details } : {}),
  ...(chapter.images?.[index] && chapter.visions?.[index]?.marks?.length ? { marks: chapter.visions[index].marks } : {}),
  ledges: chapter.visions?.[index]?.ledges || null,
  keep: chapter.images?.[index] && !chapter.visions?.[index]?.failed ? chapter.visions?.[index]?.subjects || null : null,
  placed: chapter.script.panels[index]?.placed || null,
  // The director's pick wins, then what the picture check saw, then the narrator's guess.
  sfx: (panel.sfx ?? panel.shot?.sfx) || null,
  energy: energyOf(panel.energy || chapter.visions?.[index]?.energy, panel.shot?.mood),
  // ...and when none of them names one, the weather on the story's state sheet sets the air.
  // the place's weather, which keeps falling under a panel whose own effect is sparks or a flash
  air: fxFromWeather(chapter.script.state?.weather)?.kind || null,
  fx: sourced(panel.fx !== undefined ? cleanFx(panel.fx) : chapter.visions?.[index]?.fx || cleanFx(panel.shot?.effect) || fxFromWeather(chapter.script.state?.weather), chapter),
}));
// Sparks come from one spot. Sparks with no spot named would burst from the middle of the
// picture (on the plow, in chapter 9 of Gnome Alone on Ice; Lorentz 2026-12-12), so they give way
// to the weather of the place.
function sourced(fx, chapter) {
  if (fx?.kind !== 'sparks' || fx.at) return fx;
  const air = fxFromWeather(chapter.script.state?.weather);
  return air ? { ...air, wind: fx.wind } : null;
}
const media = (image, id = SID()) => (image ? `/media/${id}/${image.file}` : null);

// ---- link previews -------------------------------------------------------------------------
// What a shared link shows: the story, or one chapter of it, with a 1200 x 630 picture cut
// from that chapter's first panel. The picture is made the first time it is asked for and
// named after the art it came from, so a repaint gets a new one. Chapters whose art cannot be
// cropped here (the first story's WebP pictures) borrow the nearest later or earlier one.
const published = chapter => chapter?.script && chapter.state !== 'generating' && chapter.state !== 'review';

function shareImage(chapter) {
  const image = chapter?.images?.[0];
  if (!image || !/\.jpg$/.test(image.file)) return null;
  const name = `og-${image.file.replace(/\.jpg$/, '')}.jpg`;
  const dir = join(storyDir(SID()), 'img');
  try {
    if (!existsSync(join(dir, name))) {
      const copy = makeCopy(readFileSync(join(dir, image.file)), 1200, 630);
      if (!copy) return null;
      writeBytes(join(dir, name), copy.bytes);
    }
    return { src: `/media/${SID()}/${name}`, w: 1200, h: 630 };
  } catch (error) { console.error('share image failed', error); return null; }
}

// n: a chapter number, or null for the story as a whole (its newest chapter's picture).
export function shareView(n = null) {
  const story = loadStory(SID());
  if (!story) return null;
  const chapters = [];
  for (let i = 1; i <= story.current; i += 1) { const chapter = loadChapter(SID(), i); if (published(chapter)) chapters.push(chapter); }
  const newest = chapters.at(-1) || null;
  const chapter = n == null ? null : chapters.find(item => item.n === n) || null;
  const from = chapter || newest;
  // The chapter's own picture, else the nearest one that has a usable picture.
  const order = from ? [...chapters].sort((a, b) => Math.abs(a.n - from.n) - Math.abs(b.n - from.n) || b.n - a.n) : [];
  let image = null, imageOf = null;
  for (const candidate of order) { image = shareImage(candidate); if (image) { imageOf = candidate.n; break; } }
  const first = chapter?.script.panels[0];
  return {
    story: { title: story.title, tagline: story.tagline, status: story.status, objective: story.objective || null },
    founding: story.status === 'genesis' && !story.genesis.result,
    pitching: story.status === 'pitch',
    newest: newest ? { n: newest.n, title: newest.script.title, open: newest.state === 'open' } : null,
    chapter: chapter ? { n: chapter.n, title: chapter.script.title, opening: first.caption || first.lines.map(line => line.text).join(' ') } : null,
    image, imageOf,
  };
}

// What readers may know about the story itself: its goal and what the founding vote decided.
const storyCard = (story, id = SID()) => ({
  audio: story.audio ? { src: media(story.audio, id) } : null,
  key: storyKey(story), // tells one story from the next in the reader's own notes
  id: story.id, title: story.title, tagline: story.tagline, status: story.status, totalChapters: story.totalChapters, pollMinutes: story.pollMinutes,
  objective: story.objective || null, stakes: story.stakes || null, premise: story.premise || null, backstory: story.coldOpen ? null : story.backstory || null,
  concept: story.concept || null,
  cast: (story.cast || []).map(member => ({ name: member.name, nature: member.nature, sheet: member.sheet || null })),
  // The founding vote in full, once it has made the story: every question, option and count.
  founding: story.genesis?.result && story.status !== 'genesis' ? foundingOf(story) : null,
});
const foundingOf = story => story.genesis.questions.map((question, index) => {
  const row = story.genesis.result[index];
  return { title: question.title, prompt: question.prompt, total: row.total, winner: row.winner, by: row.by, options: question.options.map((option, i) => ({ label: option.label, votes: row.counts[i] })) };
});

// Everything the reader page needs, with nothing internal in it (no prompts, errors or seed).
// `id` is the story's folder: the running story, or an archived one (read-only, no ballot).
export function publicView(reader, id = SID()) {
  const story = loadStory(id);
  const archived = id !== SID();
  if (!story) return { story: null, chapters: [], ballot: null, generating: !archived && Boolean(config.openrouterKey), time: iso() };
  const chapters = [];
  let ballot = null;
  for (let n = 1; n <= story.current; n += 1) {
    const chapter = loadChapter(id, n);
    if (!chapter?.script || chapter.state === 'generating' || chapter.state === 'review') continue;
    chapters.push({
      n, title: chapter.script.title, comments: commentsOf(chapter, id), layout: layoutOf(chapter.script), panels: withLayout(chapter, id), artLate: Boolean(chapter.artLate),
      ...(chapter.script.index?.length ? { index: chapter.script.index.map(({ term, also, what, how, page }) => ({ term, also, what, how, page })) } : {}),
      publishedAt: chapter.publishedAt,
      consequences: chapter.script.consequences || [],
      conditions: chapter.script.state ? { when: chapter.script.state.when, weather: chapter.script.state.weather } : null,
      chosen: chapter.chosen ? { picks: chapter.chosen.picks?.map(pick => ({ about: pick.about, label: pick.label })) || null, label: chapter.chosen.label, by: chapter.chosen.by || 'readers', votes: chapter.chosen.votes, total: chapter.chosen.total, d20: chapter.chosen.d20, outcome: chapter.chosen.outcome } : null,
      // How this chapter's own poll went, once it is closed: every option with its count.
      poll: chapter.result && asksOf(chapter) ? {
        questions: chapter.script.questions.map((ask, index) => { const row = chapter.result.counts[index] || []; return { about: ask.about, options: ask.options.map((option, at) => ({ label: option.label, votes: row[at] || 0, superVotes: chapter.result.supers?.[index]?.[at] || 0 })), total: row.reduce((a, b) => a + b, 0), winner: chapter.result.winners[index] }; }),
        total: Math.max(0, ...chapter.result.counts.map(row => row.reduce((a, b) => a + b, 0))), winner: null, by: chapter.result.by, tieBroken: Boolean(chapter.result.tieBroken),
      } : chapter.result ? {
        options: chapter.script.options.map((option, index) => ({ label: option.label, votes: chapter.result.counts[index] || 0, superVotes: chapter.result.supers?.[index] || 0 })),
        total: chapter.result.counts.reduce((a, b) => a + b, 0), winner: chapter.result.winner, by: chapter.result.by, tieBroken: Boolean(chapter.result.tieBroken),
      } : null,
    });
    if (chapter.state === 'open' && !archived && asksOf(chapter)) {
      ballot = {
        chapter: n, closesAt: chapter.closesAt, extended: chapter.extended || 0,
        questions: chapter.script.questions.map((ask, index) => {
          const row = quickTally(askKey(n, index), ask.options.length), sup = superTally(SID(), askKey(n, index), ask.options.length);
          return { id: index, title: ask.about, prompt: '', options: ask.options.map((option, at) => ({ label: option.label, votes: row[at], superVotes: sup.votes[at], supers: sup.count[at] })), total: row.reduce((a, b) => a + b, 0), myVote: reader ? readVote(SID(), askKey(n, index), reader) : null };
        }),
      };
    } else if (chapter.state === 'open' && !archived) {
      const counts = quickTally(n, chapter.script.options.length), sup = superTally(SID(), n, chapter.script.options.length);
      ballot = {
        chapter: n, closesAt: chapter.closesAt, extended: chapter.extended || 0, dilemma: chapter.script.dilemma || '',
        options: chapter.script.options.map((option, index) => ({ label: option.label, detail: option.detail, votes: counts[index], superVotes: sup.votes[index], supers: sup.count[index] })),
        total: counts.reduce((a, b) => a + b, 0),
        myVote: reader ? readVote(SID(), n, reader) : null,
      };
    }
  }
  const atlas = story.novel?.atlas ? atlasArtView(story, id, publicAtlas(story.novel.atlas, { upTo: chapters.at(-1)?.n || 0 })) : null;
  if (archived) return { story: { ...storyCard(story, id), status: 'archived', archivedAt: story.archivedAt || null }, archive: id, chapters, atlas, ballot: null, generating: false, time: iso() };
  const current = loadChapter(SID(), story.current);
  const founding = story.status === 'genesis' || (story.status === 'paused' && story.resumeTo === 'genesis');
  const hide = unnamed(story), picking = (story.status === 'pitch' || story.resumeTo === 'pitch') && story.pitch?.casting?.length;
  const card = storyCard(story);
  return {
    story: picking ? { ...card, title: hide(card.title), tagline: hide(card.tagline), objective: hide(card.objective), stakes: hide(card.stakes), concept: hide(card.concept), backstory: hide(card.backstory), cast: [] } : card,
    chapters, ballot, atlas,
    genesis: founding ? genesisView(story, reader) : null,
    pitch: story.status === 'pitch' || (story.status === 'paused' && story.resumeTo === 'pitch') ? pitchView(story, reader) : null,
    progress: progressView(),
    generating: story.status === 'setup' || (story.status === 'genesis' && Boolean(story.genesis.result)) || (story.status === 'pitch' && Boolean(story.pitch.rebuilding)) || current?.state === 'generating' || current?.state === 'review',
    time: iso(),
  };
}

// The making-of note, if a job is at work (see startProgress). Older than ten minutes means
// the job died with its instance; the next tick starts it again and writes a fresh one.
function progressView() {
  const note = readJson(progressFile());
  if (!note || now() - Date.parse(note.updatedAt) > 600_000) return null;
  return { what: note.what, chapter: note.chapter ?? null, startedAt: note.startedAt, updatedAt: note.updatedAt, panels: note.panels || null, steps: note.steps.map(step => ({ id: step.id, label: step.label, state: step.state })) };
}

// ---- the archive ---------------------------------------------------------------------------
// A story that was reset lives on, read-only, in its own folder beside the running one.
const ARCHIVE = /^archive-[0-9]{14}$/;

export function listArchive() {
  // Stories archived before the archive was readable sat outside the stories folder: bring them in.
  try {
    for (const name of readdirSync(join(config.dataDir, 'archive'))) {
      const stamp = (name.match(/\d/g) || []).join('').slice(0, 14).padEnd(14, '0');
      if (!existsSync(storyDir(`archive-${stamp}`))) renameSync(join(config.dataDir, 'archive', name), storyDir(`archive-${stamp}`));
    }
  } catch {}
  let names = [];
  try { names = readdirSync(join(config.dataDir, 'stories')).filter(name => ARCHIVE.test(name)); } catch {}
  return names.sort().reverse().map(name => {
    const story = loadStory(name);
    if (!story || !story.current) return null;
    return { id: name, title: story.title, tagline: story.tagline, chapters: story.current, startedAt: story.createdAt, archivedAt: story.archivedAt || null, hidden: archiveHidden(name) };
  }).filter(Boolean);
}

// Which archived stories readers see is the director's call (Lorentz 2026-12-19: keep the weak
// ones for their learnings and costs, but off the public shelf). The flag sits in its own small
// file beside the story, so story.json is never rewritten for it.
const shownFile = id => join(storyDir(id), 'archive.json');
export const archiveHidden = id => readJson(shownFile(id))?.hidden === true;
export function setArchiveShown(id, shown) {
  if (!ARCHIVE.test(String(id)) || !loadStory(id)) throw Object.assign(new Error('No such archived story.'), { status: 404 });
  writeJson(shownFile(id), { hidden: !shown, at: iso() });
}

// `staff` reads a hidden story too (the desk links to every archived story).
export function archiveView(id, { staff = false } = {}) {
  if (!ARCHIVE.test(String(id)) || !loadStory(id)) return null;
  if (!staff && archiveHidden(id)) return null;
  return publicView(null, id);
}

// For the engine room on the page and /api/status.
export function engineStatus() {
  const story = loadStory(SID());
  if (!story) return null;
  const current = loadChapter(SID(), story.current);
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
const currentOf = story => (story ? loadChapter(SID(), story.current) : null);
function idle() { if (leaseAlive()) throw bad('A generation job is running. Try again when it has finished.'); }

export function directorView() {
  const story = loadStory(SID());
  if (!story) return { story: null, chapters: [], jobRunning: leaseAlive(), time: iso() };
  const chapters = [];
  for (let n = 1; n <= story.current; n += 1) {
    const chapter = loadChapter(SID(), n);
    if (!chapter) continue;
    const options = chapter.script?.options || [];
    const asked = asksOf(chapter);
    const askCounts = asked ? (chapter.result?.counts || asked.map((ask, index) => tally(SID(), askKey(n, index), ask.options.length))) : null;
    const counts = asked ? [] : chapter.result?.counts || (options.length ? tally(SID(), n, options.length) : []);
    chapters.push({
      n, state: chapter.state, script: chapter.script || null, images: (chapter.script?.panels || []).map((_, index) => imageOf(chapter, index)?.src || null),
      imageBytes: (chapter.images || []).map(image => (image ? (image.variants?.length ? image.variants.map(variant => variant.bytes) : [image.bytes || null]) : [])), artLate: Boolean(chapter.artLate),
      chosen: chapter.chosen || null, counts, askCounts, winners: chapter.result?.winners || null, total: asked ? Math.max(0, ...askCounts.map(row => row.reduce((a, b) => a + b, 0))) : counts.reduce((a, b) => a + b, 0), winner: chapter.result?.winner ?? null,
      closesAt: chapter.closesAt || null, extended: chapter.extended || 0, publishedAt: chapter.publishedAt || null,
      looks: (chapter.script?.panels || []).map((_, index) => { const vision = chapter.visions?.[index]; return vision ? { failed: Boolean(vision.failed), faces: (vision.subjects || []).filter(subject => subject.kind === 'face').map(subject => subject.name), anatomy: vision.anatomy || null, paints: vision.paints || null } : null; }),
      visionFailed: Boolean(chapter.images?.some(Boolean)) && (!chapter.visions || chapter.visions.some(vision => vision?.failed)),
      attempts: chapter.attempts || 0, errors: chapter.errors || [], comments: chapter.script ? commentsOf(chapter) : [], plan: chapter.plan || null, level: chapter.level ? withViews(chapter.level) : null, staging: chapter.level ? (chapter.script?.panels || []).map((panel, index) => stageBrief(chapter.level, panel.stage, { size: cleanShot(panel.shot, index).size, picture: panel.picture })) : null, textModel: chapter.textModel || null, directorNote: chapter.directorNote || '',
    });
  }
  return {
    genesis: story.genesis ? { ...genesisView(story, null), suggestions: (story.genesis.suggestions || []).map(({ id, question, label, detail, state, at }) => ({ id, question, label, detail, state, at })), minutes: story.genesis.minutes, attempts: story.genesis.attempts, closedBy: story.genesis.closedBy || null } : null,
    archive: listArchive(),
    pitch: story.pitch && !story.current ? pitchView(story, null) : null,
    story: {
      tagline: story.tagline || '',
      look: story.look || '', backstory: story.backstory || null, objective: story.objective || null, stakes: story.stakes || null, opposition: story.opposition || null, rules: story.rules || [], world: story.world || [], premise: story.premise || null,
      cast: story.cast || [], resumeTo: story.resumeTo || null,
      // Everyone else in the story, with the look their first drawing fixed and its cut-out.
      people: Object.entries(story.extras || {}).map(([name, look]) => ({ name, look, firstDrawn: story.drawn?.[name] || null, portrait: story.portraits?.[name] ? `/media/${SID()}/${story.portraits[name].file}` : null })),
      id: story.id, title: story.title, status: story.status, error: story.error || story.setupError || null, current: story.current,
      totalChapters: story.totalChapters, pollMinutes: story.pollMinutes, pollStyle: styleOf(story), pipeline: pipelineOf(story), review: Boolean(story.review), direction: story.direction || '', genre: genreOf(story), genres: GENRE_IDS.map(id => ({ id, label: GENRES[id].label, detail: GENRES[id].detail })),
      nextNote: story.nextNote || '', facts: story.facts, spendUsd: costSummary().totalUsd, sheet: story.sheet ? `${media(story.sheet)}?v=${Date.parse(story.createdAt)}` : null, createdAt: story.createdAt, audio: story.audio ? { ...story.audio, src: media(story.audio) } : null, state: story.state || null, audioError: story.audioError || null, soundNote: story.soundNote || '',
    },
    planCamera: planCamera(story), pipeline: pipelineOf(story), levels: Object.values(story.levels || {}).map(withViews), scene: story.scene || null,
    chapters, costs: costSummary(25), jobRunning: leaseAlive(), models: Object.fromEntries(ROLES.map(role => [role.id, modelOf(role.id).id])), modelRoles: rolesView(story), time: iso(),
  };
}

export function setDials({ review, direction, nextNote, pollMinutes, budgetUsd, chapters, look, pollStyle, planCamera, painterGuide, pipeline, genre }) {
  const story = loadStory(SID());
  if (!story) throw bad('There is no story yet.');
  if (typeof review === 'boolean') story.review = review;
  if (typeof planCamera === 'boolean') story.planCamera = planCamera; // whether the painter's plan picture marks the camera
  if (PIPELINES.includes(pipeline)) story.pipeline = pipeline; // v3 (studio, default), lean (v2) or the full chain of checks
  if (painterGuide !== undefined) delete story.painterGuide; // the 3D sketch is gone; an old setting is cleared
  if (pollStyle === 'questions' || pollStyle === 'decision') story.pollStyle = pollStyle; // applies from the next chapter written
  if (typeof direction === 'string') story.direction = text(direction, 2000);
  if (genre !== undefined) story.genre = GENRES[genre] ? genre : null; // applies from the next chapter written; empty = no genre playbook
  if (typeof nextNote === 'string') story.nextNote = text(nextNote, 1000);
  if (typeof look === 'string' && text(look, 700) && text(look, 700) !== story.look && story.status !== 'genesis') {
    // A new art style needs a new model sheet in that style; it is painted before the next picture.
    story.look = text(look, 700);
    story.sheet = null;
    story.sheetWanted = true;
  }
  if (budgetUsd !== undefined) {
    const budget = Number(budgetUsd);
    if (!(budget >= 0 && budget <= 1000)) throw bad('The monthly budget must be between $0 and $1000.', 400);
    story.monthlyBudgetUsd = budget;
  }
  if (chapters !== undefined) {
    // null or 0: open-ended. A number: the story ends with that chapter.
    const length = chapters === null || chapters === '' ? 0 : Number(chapters);
    if (!Number.isInteger(length) || length < 0 || length > 10000) throw bad('The length must be a whole number of chapters, or empty for an open-ended story.', 400);
    if (length && (length < story.current || (length === story.current && currentOf(story)?.state !== 'generating' && currentOf(story)?.state !== 'review'))) throw bad(`Chapter ${story.current} is already out, so the story must run longer than that.`, 400);
    story.totalChapters = length || null;
  }
  if (pollMinutes !== undefined) {
    const minutes = Number(pollMinutes);
    if (!(minutes >= 1 && minutes <= 10080)) throw bad('Poll length must be between 1 minute and 7 days.', 400);
    story.pollMinutes = minutes; // applies from the next poll that opens
  }
  saveStory(story);
  // Turning approval off releases a draft that was waiting, or it would wait forever.
  const chapter = currentOf(story);
  if (!story.review && chapter?.state === 'review' && !leaseAlive()) publish(loadStory(SID()), chapter);
}

// Votes on the open poll (for three questions: the most answered question).
function pollTotal(chapter) {
  if (asksOf(chapter)) return Math.max(0, ...chapter.script.questions.map((ask, index) => tally(SID(), askKey(chapter.n, index), ask.options.length).reduce((a, b) => a + b, 0)));
  return tally(SID(), chapter.n, chapter.script.options.length).reduce((a, b) => a + b, 0);
}

// Manual generation: close the open poll now and write the next chapter. `choice` is
// { option: index } to pick an option, { custom: { label, detail } } for the director's own
// storyline, or empty to go with the leading vote (refused when nobody voted).
export function generateNow(choice = {}) {
  idle();
  const story = loadStory(SID());
  const chapter = currentOf(story);
  if (!story || story.status !== 'running' || chapter?.state !== 'open') throw bad('There is no open poll to close right now.');
  let forced = { leading: true };
  if (choice.custom) {
    const label = text(choice.custom.label, 90);
    if (!label) throw bad('Write the action the heroes take.', 400);
    forced = { custom: { label, detail: text(choice.custom.detail, 240) } };
  } else if (Array.isArray(choice.picks) && asksOf(chapter)) {
    forced = { picks: choice.picks.map(pick => (Number.isInteger(pick) ? pick : null)) };
  } else if (choice.option !== undefined) {
    const option = choice.option;
    if (typeof option !== 'number' || !Number.isInteger(option) || option < 0 || option >= chapter.script.options.length) throw bad('Unknown option.', 400);
    forced = { option };
  }
  // No chapter for nobody (Lorentz, 2026-12-12): with no votes in, the director must make the
  // call themselves (an option, picks or their own storyline); "the narrator picks" spends
  // credits on a chapter no person asked for.
  const nobody = forced.leading || (forced.picks && forced.picks.every(pick => pick == null));
  if (nobody && pollTotal(chapter) === 0) throw bad('Nobody has voted on this poll yet, so no chapter is written. Pick an option or write your own storyline to call it yourself.');
  const next = closePoll(story, chapter, forced);
  if (typeof choice.note === 'string' && choice.note.trim()) saveChapter(SID(), { ...next, directorNote: text(choice.note, 1000) });
  return dispatch('chapter', { chapter: next.n, by: 'director' }, runChapter); // null: the next tick starts it
}

function draftOf() {
  const story = loadStory(SID());
  const chapter = currentOf(story);
  if (chapter?.state !== 'review') throw bad('There is no draft waiting for review.');
  return { story, chapter };
}

export function saveDraft(script) {
  idle();
  const { story, chapter } = draftOf();
  const panels = Array.isArray(script?.panels) ? script.panels.map((panel, index) => ({ ...panel, shot: panel?.shot || chapter.script.panels[index]?.shot, stage: panel?.stage || chapter.script.panels[index]?.stage })) : script?.panels;
  const clean = validateScript({ ...script, panels, dilemma: script?.dilemma ?? chapter.script.dilemma, questions: script?.questions ?? chapter.script.questions, state: script?.state ?? chapter.script.state, layout: chapter.script.layout, tempo: script?.tempo ?? chapter.script.tempo, consequences: script?.consequences ?? chapter.script.consequences, recap: script?.recap || chapter.script.recap, facts: script?.facts ?? chapter.script.facts, changes: script?.changes ?? chapter.script.changes }, { last: isLast(story, chapter.n), level: chapter.level || null, start: chapter.sceneStart?.who || [], cast: story.cast.map(member => member.name) });
  saveChapter(SID(), { ...chapter, script: clean, editedAt: iso() });
}

export function publishDraft() {
  idle();
  const { story, chapter } = draftOf();
  publish(story, chapter);
}

// The director redraws a floor plan by hand (the Levels tab). The same checks as for the level
// designer apply. The newest chapter, if it uses this plan, is repainted from the new one.
export function saveLevel(id, raw) {
  idle();
  const story = loadStory(SID());
  const old = story?.levels?.[slug(id)];
  if (!old) throw bad('There is no floor plan with that id.');
  const { level, problems } = cleanLevel({ ...raw, marks: raw?.marks ?? old.marks, madeIn: old.madeIn }, old.id);
  if (problems.length) throw bad(`The plan was not saved: ${problems.slice(0, 4).join('; ')}.`);
  saveStory({ ...story, levels: { ...story.levels, [old.id]: level } });
  const chapter = currentOf(story);
  if (chapter?.level?.id === old.id) saveChapter(SID(), { ...chapter, level: { ...level, marks: level.marks.filter(mark => mark.n < chapter.n) } });
  return level;
}

// Throw the draft's text (and its picture) away and write it again, with an optional note.
export function rewriteDraft(note) {
  idle();
  const { chapter } = draftOf();
  saveChapter(SID(), { ...chapter, state: 'generating', script: null, level: null, levelLink: null, images: null, visions: null, artDone: false, artLate: false, attempts: 0, errors: [], partial: null, directorNote: text(note, 1000) });
  return dispatch('chapter', { chapter: chapter.n, by: 'director', rewrite: true }, runChapter);
}

// The newest chapter is already out, but nobody has voted on it yet: write and paint it again.
// With votes in, it stays, because those readers chose between the options as they were.
export function rewriteChapter(note, force = false) {
  idle();
  const story = loadStory(SID());
  const chapter = currentOf(story);
  if (!story || story.status !== 'running' || !chapter?.script || chapter.state !== 'open') throw bad('Only the newest chapter can be rewritten, while its poll is open.');
  // Votes normally protect a chapter. The director may still rewrite it on purpose; the votes
  // were about alternatives that will no longer exist, so they are thrown away.
  if (hasVotes(chapter)) {
    if (!force) throw bad('Readers have already voted on this chapter, so it stays as it is.');
    for (const key of [chapter.n, ...[0, 1, 2].map(index => askKey(chapter.n, index))]) { clearVotes(SID(), key); tallyCache.delete(key); }
  }
  const facts = new Set(chapter.script.facts || []);
  // The place goes back to how the chapter found it: its own plan and its changes are dropped,
  // and the state of the world is the one the chapter before left (not this chapter's own ending).
  const levels = Object.fromEntries(Object.entries(story.levels || {}).filter(([, level]) => level.madeIn !== chapter.n).map(([id, level]) => [id, { ...level, marks: (level.marks || []).filter(mark => mark.n !== chapter.n), exits: (level.exits || []).map(({ leads, leadsIn, ...exit }) => (leadsIn === chapter.n ? exit : { ...exit, ...(leads ? { leads, leadsIn } : {}) })) }]));
  saveStory({ ...story, facts: story.facts.filter(fact => !facts.has(fact)), marks: (story.marks || []).filter(mark => mark.n !== chapter.n), state: chapter.n > 1 ? loadChapter(SID(), chapter.n - 1)?.script?.state || story.state || null : null, levels, scene: chapter.sceneStart !== undefined ? chapter.sceneStart : story.scene || null });
  saveChapter(SID(), { ...chapter, state: 'generating', script: null, level: null, levelLink: null, images: null, visions: null, artDone: false, artLate: false, attempts: 0, errors: [], partial: null, closesAt: null, publishedAt: null, directorNote: text(note, 1000) });
  return dispatch('chapter', { chapter: chapter.n, by: 'director', rewrite: true }, runChapter);
}

// ---- the soundtrack --------------------------------------------------------------------------
// One short instrumental bed per story, made once and looped quietly on the reader page for
// those who switch the sound on. It is asked for as background: no melody that demands
// attention, no vocals, an even level from start to end so the loop point does not jump.
function musicPrompt(story) {
  const chosen = story.genesis?.result ? chosenOf(story) : [];
  const of = id => chosen.find(row => row.id === id)?.label;
  return [
    'Compose a 30 second instrumental background piece for a comic, to be looped quietly while someone reads.',
    `The story: "${story.title}". ${story.tagline}`,
    `The world: ${story.world.slice(0, 2).join(' ')}`,
    [of('era') && `Age: ${of('era')}.`, of('place') && `Place: ${of('place')}.`, of('tone') && `Tone: ${of('tone')}.`].filter(Boolean).join(' '),
    story.soundNote ? `Direction from the director: ${story.soundNote}` : '',
    'Requirements: strictly instrumental, no vocals, no lyrics, no spoken words, no sound effects. Ambient and understated: a slow, sparse bed of two or three instruments that fit the age and place, with soft texture underneath. Low intensity, no drums hits that stand out, no build-up, no climax, no ending flourish. Keep the same tempo, key and loudness from the first second to the last, and start and end on the same sustained harmony, so the piece can repeat seamlessly.',
  ].filter(Boolean).join('\n');
}

async function runSoundtrack({ log }) {
  const story = loadStory(SID());
  if (!story?.world?.length) return { skipped: true };
  try {
    const made = await compose({ prompt: musicPrompt(story) });
    const file = `theme-${createHash('sha256').update(made.bytes).digest('hex').slice(0, 6)}.${made.ext}`;
    writeBytes(join(storyDir(SID()), 'img', file), made.bytes);
    markCall(made.span, { audio: file, verdict: 'kept', why: 'The story\'s theme, looped quietly for readers who switch the sound on.' });
    const fresh = loadStory(SID());
    saveStory({ ...fresh, audio: { file, mediaType: made.mediaType, bytes: made.bytes.length, model: made.model, at: iso() }, audioError: null });
    log({ step: 'music', ok: true, cost: made.cost, bytes: made.bytes.length });
    return { soundtrack: file, costUsd: made.cost };
  } catch (error) {
    const fresh = loadStory(SID());
    saveStory({ ...fresh, audioError: String(error.message || error).slice(0, 300) });
    log({ step: 'music', ok: false, error: String(error.message || error) });
    throw error;
  }
}

// Director: make the story's soundtrack, or make it again (optionally with a note on how it
// should sound). Works while the story is paused; it writes no chapter.
export function makeSoundtrack(note) {
  idle();
  const story = loadStory(SID());
  if (!story?.world?.length) throw bad('There is no story to score yet.');
  if (note !== undefined) saveStory({ ...story, soundNote: text(note, 300) });
  return dispatch('soundtrack', {}, runSoundtrack);
}
export function removeSoundtrack() {
  const story = loadStory(SID());
  if (story) saveStory({ ...story, audio: null });
}

// ---- what a signed-in reader gets ------------------------------------------------------------
const storyKey = story => createHash('sha256').update(`${story.seed}:key`).digest('hex').slice(0, 12);

// Every vote this voting id cast in the running story, oldest first, with how it went.
export function voteHistory(reader) {
  const story = loadStory(SID());
  if (!story || !reader) return [];
  const rows = [];
  for (let n = 1; n <= story.current; n += 1) {
    const chapter = loadChapter(SID(), n);
    if (!chapter?.script || !chapter.publishedAt) continue;
    const asks = asksOf(chapter);
    const add = (about, options, picked, winner) => { if (picked != null && options[picked]) rows.push({ chapter: n, title: chapter.script.title, about, label: options[picked].label, open: chapter.state === 'open', won: chapter.result ? winner === picked : null }); };
    if (asks) asks.forEach((ask, index) => add(ask.about, ask.options, readVote(SID(), askKey(n, index), reader), chapter.result?.winners?.[index]));
    else add(chapter.script.dilemma || 'The decision', chapter.script.options, readVote(SID(), n, reader), chapter.result?.winner);
  }
  return rows;
}

// A chapter a reader may keep as a favourite: it must be out.
export function favoriteTarget(n) {
  const story = loadStory(SID());
  const chapter = story && Number.isInteger(n) ? loadChapter(SID(), n) : null;
  if (!chapter?.script || !chapter.publishedAt) throw bad('Unknown chapter.', 404);
  return { story: storyKey(story), storyTitle: story.title, n, title: chapter.script.title };
}
export const currentStoryKey = () => { const story = loadStory(SID()); return story ? storyKey(story) : null; };

// Comments: readers argue for an alternative while the poll is open. Text only, short, a few
// per reader; the author and the director can remove one.
const commentsFile = (n, id = SID()) => join(storyDir(id), 'comments', `${n}.json`);
const commentsOf = (chapter, id = SID()) => (readJson(commentsFile(chapter.n, id))?.comments || []).map(item => ({ id: item.id, by: item.user, name: item.name, question: item.question, option: item.option, label: item.label, text: item.text, at: item.at }));
const lastComment = new Map(); // user -> time
export function addComment(user, n, { question, option, text: words }) {
  const story = loadStory(SID());
  const chapter = story && loadChapter(SID(), story.current);
  if (!chapter || chapter.n !== n || chapter.state !== 'open') throw bad('Comments are open while the poll is open.');
  const body = text(words, 400);
  if (body.length < 3) throw bad('Write a few words.', 400);
  const asks = asksOf(chapter);
  const options = asks ? asks[question]?.options : chapter.script.options;
  const label = Number.isInteger(option) && options?.[option] ? options[option].label : null;
  const file = commentsFile(n);
  const comments = readJson(file)?.comments || [];
  if (comments.filter(item => item.user === user.id).length >= 5) throw bad('You have made your case five times on this poll. Let others have a say.', 429);
  if (now() - (lastComment.get(user.id) || 0) < 15_000) throw bad('Wait a few seconds before the next comment.', 429);
  if (comments.length >= 300) throw bad('This poll has all the comments it can hold.', 429);
  lastComment.set(user.id, now());
  if (lastComment.size > 5000) lastComment.clear();
  comments.push({ id: randomBytes(6).toString('hex'), user: user.id, name: user.name, question: asks && label != null ? question : null, option: label != null ? option : null, label, text: body, at: iso() });
  writeJson(file, { comments });
}
// user: the author; null means the director.
export function removeComment(n, id, user = null) {
  const file = commentsFile(Number(n));
  const comments = readJson(file)?.comments || [];
  const target = comments.find(item => item.id === id);
  if (!target || (user && target.user !== user.id)) throw bad('Unknown comment.', 404);
  writeJson(file, { comments: comments.filter(item => item.id !== id) });
}

// Moderation: every comment on the running story, newest first, with its author's id.
export function allComments(limit = 100) {
  let files = [];
  try { files = readdirSync(join(storyDir(SID()), 'comments')).filter(name => /^\d+\.json$/.test(name)); } catch {}
  const rows = [];
  for (const name of files) for (const item of readJson(join(storyDir(SID()), 'comments', name))?.comments || []) rows.push({ chapter: Number(name.slice(0, -5)), id: item.id, by: item.user, name: item.name, label: item.label, text: item.text, at: item.at });
  return rows.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, limit);
}
export const commentsBy = userId => allComments(100_000).filter(item => item.by === userId);
// Removes everything one user wrote on the running story. Returns how many comments went.
export function removeCommentsBy(userId) {
  let files = [], removed = 0;
  try { files = readdirSync(join(storyDir(SID()), 'comments')).filter(name => /^\d+\.json$/.test(name)); } catch {}
  for (const name of files) {
    const file = join(storyDir(SID()), 'comments', name);
    const comments = readJson(file)?.comments || [];
    const kept = comments.filter(item => item.user !== userId);
    if (kept.length !== comments.length) { removed += comments.length - kept.length; writeJson(file, { comments: kept }); }
  }
  return removed;
}
// What one reader proposed for the founding vote, and rejecting all of it that is still shown.
export function suggestionsBy(reader) {
  const story = loadStory(SID());
  return (story?.genesis?.suggestions || []).filter(item => item.reader === reader).map(({ id, question, label, detail, state, at }) => ({ id, question, label, detail, state, at }));
}
export function rejectSuggestionsBy(reader) {
  let count = 0;
  for (const item of suggestionsBy(reader)) { if (item.state === 'pending' || item.state === 'approved') { try { moderate(item.id, 'reject'); count += 1; } catch {} } }
  return count;
}

// Director: where one panel's caption and bubbles go, dragged into place on the reader page.
// spots: one [x, y] per piece (the caption if there is one, then the lines), as fractions of
// the frame; null goes back to automatic placement. Works on any chapter; costs nothing.
export function setLetters(n, index, spots) {
  const chapter = loadChapter(SID(), Number(n));
  const panel = chapter?.script?.panels?.[index];
  if (!panel) throw bad('Unknown chapter or panel.', 400);
  const pieces = panel.talk ? panel.lines.length : (panel.caption ? 1 : 0) + (panel.lines?.length || 0); // a talk page: one spot per line
  let placed = null;
  if (spots != null) {
    if (!Array.isArray(spots) || spots.length !== pieces || !spots.every(spot => Array.isArray(spot) && spot.length === 2 && spot.every(value => Number.isFinite(value) && value > -1 && value < 2))) throw bad('Send one [x, y] pair per caption and line.', 400);
    placed = spots.map(([x, y]) => [Math.round(x * 10000) / 10000, Math.round(y * 10000) / 10000]);
  }
  const panels = chapter.script.panels.map((item, i) => (i === index ? { ...item, placed } : item));
  saveChapter(SID(), { ...chapter, script: { ...chapter.script, panels } });
}

// The director sets or clears the moving effect on a published panel.
export function setEffect(n, index, effect, at = null, wind = null, sfx = undefined, { color = undefined, to = undefined } = {}) {
  const chapter = loadChapter(SID(), Number(n));
  const panel = chapter?.script?.panels?.[index];
  if (!panel) throw bad('Unknown chapter or panel.', 400);
  const value = String(effect || 'none').toLowerCase();
  if (!EFFECTS.includes(value)) throw bad(`Effect must be one of: ${EFFECTS.join(', ')}.`, 400);
  // Keep the spot the picture check found when the director only changes the kind.
  const seen = chapter.visions?.[index]?.fx;
  const fx = cleanFx({ kind: value, at: at ?? seen?.at, wind: wind ?? seen?.wind, color: color ?? seen?.color, to: to ?? seen?.to }); // null = no effect, by the director's choice
  const word = sfx === undefined ? undefined : text(sfx, 12);
  const panels = chapter.script.panels.map((item, i) => (i === index ? { ...item, fx, ...(word === undefined ? {} : { sfx: word }) } : item));
  saveChapter(SID(), { ...chapter, script: { ...chapter.script, panels } });
}

export function repaint(n = null, panel = null, note = '') {
  idle();
  const story = loadStory(SID());
  const chapter = n ? loadChapter(SID(), Number(n)) : currentOf(story);
  if (!chapter?.script || !['review', 'open', 'closed'].includes(chapter.state)) throw bad('That chapter has no script to paint from.');
  const only = panel == null ? null : Number(panel) - 1; // panels are numbered from 1 on the desk
  if (only != null && !chapter.script.panels[only]) throw bad('That chapter has no such panel.', 400);
  const wish = text(note, 400);
  return dispatch('repaint', { chapter: chapter.n, by: 'director', ...(only != null ? { panel: only + 1 } : {}), ...(wish ? { note: wish } : {}) }, job => runRepaint(job, chapter.n, only, wish));
}

// Side-by-side trials (Lorentz, 2026-12-11: "perhaps we need to iterate a bit on this"): one panel
// painted again with each of a few painter set-ups (what guides the layout, which painter), each
// picture put through the same check as the real ones. The chapter's own art is never touched;
// the results are listed on the Levels tab. Kept in trials.json beside the story, newest first.
const trialsFile = () => join(storyDir(SID()), 'trials.json');
export const trialsView = () => ({ trials: (readJson(trialsFile()) || []).map(item => ({ ...item, media: `/media/${SID()}/` })) });
export function trial(n, panel, setups = [], stage = null) {
  idle();
  const saved = loadChapter(SID(), Number(n));
  const index = Number(panel) - 1;
  if (!saved?.script?.panels?.[index]) throw bad('That chapter has no such panel.', 400);
  // The director may try the panel with another staging (a camera that can see the people).
  let chapter = saved;
  if (stage && saved.level) {
    const problems = [], clean = cleanStage(stage, saved.level, problems);
    if (!clean?.camera || problems.length) throw bad(`That staging does not fit the plan: ${problems.join('; ') || 'it needs a camera'}.`, 400);
    chapter = { ...saved, script: { ...saved.script, panels: saved.script.panels.map((item, i) => (i === index ? { ...item, stage: clean } : item)) } };
  }
  const runs = (Array.isArray(setups) ? setups : []).slice(0, 4).map(setup => ({ guide: 'plan', model: /^[a-z0-9][\w.-]*\/[\w.:-]+$/i.test(String(setup?.model || '')) ? String(setup.model) : '' }));
  if (!runs.length) throw bad('Name at least one set-up: { model }.', 400);
  return dispatch('trial', { chapter: chapter.n, panel: index + 1, by: 'director', setups: runs, ...(chapter !== saved ? { stage: chapter.script.panels[index].stage } : {}) }, async ({ owner, log }) => {
    const story = await ensureSheet(owner, log);
    const fail = (step, error) => log({ step, ok: false, error: String(error.message || error) });
    traceNote(`Side-by-side trial of panel ${index + 1}`, `The same panel painted ${runs.length} way(s): ${runs.map(run => `${run.guide}${run.model ? ` with ${run.model}` : ''}`).join('; ')}. The chapter's own pictures are not changed.`);
    const results = await Promise.all(runs.map(async run => {
      const art = await paintOne(story, chapter, index, chapter.images?.[0] || null, fail, [], 'paint', 0, '', { guide: run.guide, model: run.model, trial: true });
      if (!art) return { ...run, failed: true };
      const image = saveArt(chapter.n, index, { ...art, id: `trial-${art.id}` }, shapesOf(chapter.script)[index] === 'wide');
      const vision = await look(story, { ...chapter, images: chapter.script.panels.map((_, i) => (i === index ? image : null)) }, index, log, art.id);
      return { ...run, model: art.model || run.model, file: image.variants?.find(variant => variant.w >= 1200)?.file || image.file, guides: art.guides || [], costUsd: art.cost ?? null, flaws: vision.failed ? null : vision.anatomy, softened: false };
    }));
    const entry = { at: iso(), chapter: chapter.n, panel: index + 1, ...(chapter !== saved ? { stage: chapter.script.panels[index].stage } : {}), current: chapter.images?.[index]?.variants?.find(variant => variant.w >= 1200)?.file || chapter.images?.[index]?.file || null, results };
    writeJson(trialsFile(), [entry, ...(readJson(trialsFile()) || [])].slice(0, 20));
    return { chapter: chapter.n, panel: index + 1, painted: results.filter(item => !item.failed).length };
  });
}

// ---- consistency benchmark (server/bench.mjs) ---------------------------------------------
// The fixed story painted by the live pipeline in its own folder, then judged chapter by chapter
// against fixed statements. Runs are kept in stories/bench/runs, newest first on the desk.
const benchRunsDir = () => join(storyDir(BENCH_ID), 'runs');
const benchKey = () => createHash('sha256').update(JSON.stringify([BENCH_STORY.look, BENCH_STORY.cast])).digest('hex').slice(0, 12);
const MODEL_ID = /^[a-z0-9][\w.-]*\/[\w.:-]+$/i;
export function benchView() {
  let files = [];
  try { files = readdirSync(benchRunsDir()).filter(name => name.endsWith('.json')).sort().reverse(); } catch {}
  const runs = files.slice(0, 30).map(name => readJson(join(benchRunsDir(), name))).filter(Boolean);
  return {
    story: { title: BENCH_STORY.title, tagline: BENCH_STORY.tagline, look: BENCH_STORY.look, cast: BENCH_STORY.cast, version: BENCH_VERSION, chapters: BENCH_CHAPTERS.map(chapter => ({ n: chapter.n, title: chapter.title, recap: chapter.recap, panels: chapter.panels.map(panel => ({ picture: panel.picture, caption: panel.caption, lines: panel.lines, must: panel.must, truth: panel.truth, size: panel.shot.size })), story: chapter.story })) },
    sheet: loadStory(BENCH_ID)?.sheet?.file || null,
    runs, media: `/media/${BENCH_ID}/`, models: modelNames(), running: leaseAlive(),
  };
}
// A run in progress is kept in pending.json beside the benchmark story: the chapters still to do
// and those already judged. An instance can die under a long job (the first live run lost its job
// after chapter 1), so the next tick picks the run up where it stopped, finished pictures kept.
const benchPendingFile = () => join(storyDir(BENCH_ID), 'pending.json');
export const benchPending = () => readJson(benchPendingFile());
export function bench({ chapters = null, models = {}, freshSheet = false, freshPlates = false, pipeline = 'v3' } = {}) {
  idle();
  const pick = (Array.isArray(chapters) && chapters.length ? chapters.map(Number) : BENCH_CHAPTERS.map(chapter => chapter.n)).filter(n => BENCH_CHAPTERS.some(chapter => chapter.n === n));
  if (!pick.length) throw bad('Name chapters of the benchmark story.', 400);
  const ai = Object.fromEntries(Object.entries(models || {}).filter(([role, id]) => ['image', 'vision'].includes(role) && MODEL_ID.test(String(id || ''))).map(([role, id]) => [role, String(id)]));
  // The story folder is kept between runs so the cast sheet is the same for every run (one less
  // thing that varies); it is painted again only when the cast or the look changes, or on request.
  // Written before the job starts, so the run's record knows which story it belongs to.
  const old = loadStory(BENCH_ID);
  const keep = old && old.key === benchKey() && !(freshSheet === true);
  saveStory({
    id: BENCH_ID, key: benchKey(), createdAt: keep ? old.createdAt : iso(), title: `Benchmark: ${BENCH_STORY.title}`, tagline: BENCH_STORY.tagline,
    look: BENCH_STORY.look, cast: BENCH_STORY.cast, extras: {}, facts: [], marks: [], levels: {}, scene: null, state: null,
    status: 'bench', review: true, pipeline: pipeline === 'lean' ? 'lean' : 'v3', current: pick[0], plates: keep && freshPlates !== true ? old.plates || {} : {}, pollMinutes: 60, totalChapters: null,
    sheet: keep ? old.sheet || null : null, sheetWanted: !(keep && old.sheet), ai,
  });
  writeJson(benchPendingFile(), { at: iso(), pick, ai, jobs: [], chapters: [], tries: 0 });
  return resumeBench();
}
// Starts (or picks up) the pending run as a job. Null when no run is pending or the slot is taken.
function resumeBench() {
  const pending = benchPending();
  if (!pending) return null;
  if (pending.tries >= 4) { rmSync(benchPendingFile(), { force: true }); return null; } // a run that keeps dying is dropped
  writeJson(benchPendingFile(), { ...pending, tries: pending.tries + 1 });
  return dispatch('bench', { chapters: pending.pick, models: pending.ai, by: 'director', ...(pending.jobs.length ? { resumed: pending.jobs.length } : {}) }, ({ owner, log }) => runBench({ owner, log }), BENCH_ID);
}
async function runBench({ owner, log }) {
  let pending = benchPending();
  if (!pending) return { skipped: true };
  pending = { ...pending, jobs: [...pending.jobs, jobNow] };
  writeJson(benchPendingFile(), pending);
  const { pick, ai } = pending;
  const story0 = loadStory(BENCH_ID), keep = Boolean(story0?.sheet) && !story0.sheetWanted;
  traceNote(pending.jobs.length > 1 ? 'Consistency benchmark, picked up again' : 'Consistency benchmark', `The fixed story "${BENCH_STORY.title}" (version ${BENCH_VERSION}), chapters ${pick.join(', ')}, painted by the live painting pipeline: no planner, no narrator, the panels are written by hand. Then a judge reads each chapter's pictures against fixed statements.${pending.chapters.length ? ` Chapters ${pending.chapters.map(chapter => chapter.n).join(', ')} were done by an earlier job of this run.` : ''}`, { painter: modelOf('image').id, check: modelOf('vision').id, overrides: ai, sheet: keep ? 'kept from an earlier run' : 'painted for this run' });
  for (const n of pick) {
    if (pending.chapters.some(chapter => chapter.n === n)) continue;
    const spec = BENCH_CHAPTERS.find(chapter => chapter.n === n);
    // A chapter this run already began keeps the pictures it has (runChapter paints what is missing).
    const begun = loadChapter(BENCH_ID, n);
    if (!(begun?.run === pending.at && begun.state === 'generating')) {
      const level = benchLevel(spec.plan);
      const before = BENCH_CHAPTERS.find(chapter => chapter.n === n - 1);
      const start = before && before.plan === spec.plan ? (before.panels.at(-1).stage.who || []) : [];
      const script = validateScript(benchRaw(spec), { last: true, strict: true, known: BENCH_STORY.title, cast: BENCH_STORY.cast.map(c => c.name), level, start, layout: spec.layout });
      saveChapter(BENCH_ID, { n, run: pending.at, state: 'generating', attempts: 0, createdAt: iso(), script, textModel: 'written by hand', level, sceneStart: null, levelLink: null, plan: null });
    }
    saveStory({ ...loadStory(BENCH_ID), current: n });
    progress = null;
    await runChapter({ owner, log });
    fence(owner);
    const done = loadChapter(BENCH_ID, n);
    const panels = done.script.panels.map((panel, index) => {
      const image = done.images?.[index];
      return { picture: panel.picture, caption: panel.caption, lines: panel.lines, must: panel.must, size: panel.shot.size, file: image ? (image.variants?.find(variant => variant.w >= 800) || image).file : null, paints: done.visions?.[index]?.paints || (image ? 1 : 0), misses: done.visions?.[index]?.anatomy || [] };
    });
    // A chapter whose own paints all failed (e.g. the provider is out of credits) runs over the
    // chapter before's art. Judging that would score old pictures, so it is left out and the run stops.
    if (done.artLate || panels.some(panel => panel.file && !panel.file.startsWith(`c${String(n).padStart(4, '0')}-`))) {
      const why = 'No picture of its own could be painted (see the paint errors in the trace); not judged.';
      pending = { ...benchPending(), chapters: [...pending.chapters, { n, title: spec.title, panels, results: [], breaks: [], judgeModel: null, judgeError: why, unpainted: true }] };
      writeJson(benchPendingFile(), pending);
      traceNote(`Chapter ${n} not judged`, why, null);
      break;
    }
    // The judge: this chapter's three pictures (and the last panel before, for reference).
    const prior = pending.chapters.at(-1)?.panels.at(-1)?.file || null;
    const asked = judgePrompt(spec, { previous: Boolean(prior) });
    const pictures = [...(prior ? [{ file: prior, what: 'the last panel of the chapter before' }] : []), ...panels.map((panel, index) => ({ file: panel.file, what: `panel ${index + 1}` }))]
      .flatMap(one => (one.file ? artReference({ file: one.file }, one.what) : []));
    let judged = { results: asked.statements.map(one => ({ ...one, shown: false, why: 'not judged' })), breaks: [] }, judgeModel = null, failed = null;
    try {
      const reply = await chatJson({ step: 'look', system: asked.system, user: asked.user, images: pictures, temperature: 0, maxTokens: 5000, reasoning: 'low', tag: { bench: true, judge: true } });
      judged = readJudge(reply.value, asked.statements);
      judgeModel = reply.model;
      const missed = judged.results.filter(one => !one.shown);
      markCall(reply.span, missed.length || judged.breaks.length ? { verdict: 'flawed', why: `${judged.results.length - missed.length} of ${judged.results.length} statements hold. ${missed.map(one => `${one.panel ? `Panel ${one.panel}` : 'Chapter'}: ${one.item}`).join('; ')}`.slice(0, 600), flaws: missed.map(one => one.item).slice(0, 6) } : { verdict: 'clean', why: `All ${judged.results.length} statements hold.` });
    } catch (error) { failed = String(error.message || error).slice(0, 300); log({ step: 'bench-judge', ok: false, error: failed }); }
    fence(owner);
    pending = { ...benchPending(), chapters: [...pending.chapters, { n, title: spec.title, panels, ...judged, judgeModel, ...(failed ? { judgeError: failed } : {}) }] };
    writeJson(benchPendingFile(), pending);
    traceNote(`Chapter ${n} judged`, `${judged.results.filter(one => one.shown).length} of ${judged.results.length} statements hold.`, { failed: judged.results.filter(one => !one.shown).map(one => `${one.panel ? `panel ${one.panel}` : 'chapter'}: ${one.item} (${one.why})`), breaks: judged.breaks });
  }
  const jobs = new Set(pending.jobs);
  const costUsd = Math.round(readCosts(BENCH_ID).filter(entry => jobs.has(entry.job)).reduce((sum, entry) => sum + (entry.costUsd || 0), 0) * 1e4) / 1e4;
  const story = loadStory(BENCH_ID);
  const chapters = pick.map(n => pending.chapters.find(chapter => chapter.n === n)).filter(Boolean);
  const record = { id: pending.jobs[0], jobs: pending.jobs, at: pending.at, endedAt: iso(), version: BENCH_VERSION, pipeline: pipelineOf(story0), chapters, score: benchScore(chapters), costUsd, models: { painter: modelOf('image').id, check: modelOf('vision').id }, overrides: ai, sheet: story.sheet?.file || null };
  writeJson(join(benchRunsDir(), `${pending.at.replace(/[^0-9]/g, '').slice(0, 14)}-${pending.jobs[0]}.json`), record);
  rmSync(benchPendingFile(), { force: true });
  pruneBench();
  return { score: record.score, costUsd };
}
// Keeps the panel pictures of the newest runs only; the records themselves are small and stay.
function pruneBench(keep = 12) {
  let files = [], all = [];
  const dir = join(storyDir(BENCH_ID), 'img');
  try { files = readdirSync(benchRunsDir()).filter(name => name.endsWith('.json')).sort().reverse(); all = readdirSync(dir); } catch { return; }
  if (files.length <= keep) return;
  const art = file => file.match(/^(c\d{4}-p\d+-[0-9a-f]+)/)?.[1] || null;
  const live = new Set(files.slice(0, keep).flatMap(name => (readJson(join(benchRunsDir(), name))?.chapters || []).flatMap(chapter => (chapter.panels || []).map(panel => art(panel.file || '')))));
  for (const file of all) if (art(file) && !live.has(art(file))) { try { rmSync(join(dir, file), { force: true }); } catch {} }
}

// Director: write (or rewrite) the heroes' character sheets for a story that is already under
// way, and their looks from the sheets. The cast's model sheet is painted again afterwards.
async function runCast({ owner, log }, note) {
  const story = loadStory(SID());
  if (!story?.cast?.length) return { skipped: true };
  const reply = await chatJson({
    step: 'cast', maxTokens: 6000, temperature: 0.4, reasoning: 'low',
    system: [
      'You write character sheets for the heroes of a comic that is already being told. Keep who they are: names, natures, what they have done and what has happened to them all stand.',
      'Reply with one JSON object only: { "cast": [ one entry per hero, same names, same order: { "name": "...", "sheet": ' + SHEET_SHAPE + ', "look": "what the painter needs, at most 45 words: kind and age first, then build, skin, hair, clothes and the one unmistakable item" } ] }',
      SHEET_RULES,
      'Keep each hero recognisable from the look they have now (hair, colours, clothes, the unmistakable item); change only what the sheet or the director\'s note requires. "gear" is what they carry at the start of the story, not what they have lost since.',
    ].join('\n'),
    user: [
      `STORY: ${story.title}. ${story.tagline}`,
      `WORLD:\n${story.world.map(line => `- ${line}`).join('\n')}`,
      `THE HEROES NOW:\n${story.cast.map(c => `- ${c.name} (${c.role}). Look: ${c.look} Nature: ${c.nature}`).join('\n')}`,
      story.facts?.length ? `FACTS SO FAR:\n${story.facts.map(fact => `- ${fact}`).join('\n')}` : '',
      note ? `THE DIRECTOR'S NOTE (follow it):\n${note}` : '',
    ].filter(Boolean).join('\n\n'),
  });
  fence(owner);
  const written = Array.isArray(reply.value?.cast) ? reply.value.cast : [];
  const fresh = loadStory(SID());
  let changed = 0;
  const cast = fresh.cast.map(member => {
    const mine = written.find(item => text(item?.name, 50).split(' ')[0].toLowerCase() === member.name.split(' ')[0].toLowerCase());
    const sheet = cleanSheet(mine?.sheet);
    if (!sheet) return member;
    changed += 1;
    const look = text(mine.look, 400);
    return { ...member, sheet, look: look.length >= 20 ? look : member.look };
  });
  markCall(reply.span, changed ? { verdict: 'accepted', why: `${changed} character sheet(s) were usable; the cast picture is painted again from them.` } : { verdict: 'rejected', why: 'No usable sheet came back; the cast is unchanged.' });
  if (!changed) throw new Error('The sheets came back unusable; the cast is unchanged.');
  saveStory({ ...fresh, cast, sheet: null, sheetWanted: true });
  log({ step: 'cast', ok: true, sheets: changed });
  await ensureSheet(owner, log);
  return { sheets: changed, costUsd: reply.cost };
}
export function writeSheets(note) {
  idle();
  const story = loadStory(SID());
  if (!story?.cast?.length) throw bad('There is no cast yet.');
  return dispatch('cast', {}, job => runCast(job, text(note, 600)));
}

// Look at the art again for every chapter whose picture was never analysed (or failed), so
// their captions can move off the faces. No repainting.
export function relayout() {
  idle();
  return dispatch('relayout', {}, async ({ owner, log }) => {
    const story = loadStory(SID());
    let done = 0;
    for (let n = 1; n <= story.current; n += 1) {
      const chapter = loadChapter(SID(), n);
      // Always the newest chapter; older ones only when they were never looked at properly.
      if (!chapter?.script || !chapter.images?.some(Boolean) || (n !== story.current && chapter.visions && !chapter.visions.some(vision => !vision || vision.failed || !vision.anatomy))) continue;
      mark(n, 'look');
      const visions = await lookAll(story, chapter, log);
      fence(owner);
      saveChapter(SID(), { ...loadChapter(SID(), n), visions });
      done += 1;
    }
    return { analysed: done };
  });
}

// Ballot edits on the open poll. An option that already has votes keeps its wording: changing
// what people voted for after the fact would falsify the vote.
export function editOption(index, { label, detail, question }) {
  const story = loadStory(SID());
  const chapter = currentOf(story);
  if (chapter?.state !== 'open') throw bad('There is no open poll.');
  const asks = asksOf(chapter);
  if (asks) {
    const ask = Number.isInteger(question) ? asks[question] : null;
    const wording = text(label, 140);
    if (!ask || !Number.isInteger(index) || index < 0 || index >= ask.options.length) throw bad('Unknown question or alternative.', 400);
    if (!wording) throw bad('An alternative needs its sentence.', 400);
    if (tally(SID(), askKey(chapter.n, question), ask.options.length)[index] > 0) throw bad('That alternative already has votes, so its wording is locked.');
    ask.options[index] = { label: wording };
    saveChapter(SID(), chapter);
    tallyCache.delete(askKey(chapter.n, question));
    return;
  }
  const options = chapter.script.options;
  const clean = { label: text(label, 90), detail: text(detail, 240) };
  if (!clean.label) throw bad('An option needs a label.', 400);
  if (typeof index !== 'number') throw bad('Unknown option.', 400);
  if (index === options.length) {
    if (options.length >= 4) throw bad('A poll holds at most 4 options.');
    options.push(clean);
  } else {
    if (!Number.isInteger(index) || index < 0 || index >= options.length) throw bad('Unknown option.', 400);
    if (tally(SID(), chapter.n, options.length)[index] > 0) throw bad('That option already has votes, so its wording is locked.');
    options[index] = clean;
  }
  saveChapter(SID(), chapter);
  tallyCache.delete(chapter.n);
}

export function setPaused(paused) {
  const story = loadStory(SID());
  if (!story) throw bad('There is no story yet.');
  if (story.status === 'ended') throw bad('The story has ended.');
  if (paused) { saveStory({ ...story, resumeTo: story.status === 'paused' ? story.resumeTo : story.status, status: 'paused', error: null }); return; }
  if (story.status !== 'paused') return;
  const chapter = currentOf(story);
  // A story that paused because a chapter could not be written gets a fresh set of attempts.
  if (chapter?.state === 'generating') saveChapter(SID(), { ...chapter, attempts: 0 });
  // A poll that ran out while paused restarts its clock, so readers get a full round.
  if (chapter?.state === 'open' && now() >= Date.parse(chapter.closesAt)) saveChapter(SID(), { ...chapter, closesAt: iso(now() + story.pollMinutes * 60_000) });
  saveStory({ ...story, status: story.current ? (story.resumeTo === 'ended' ? 'ended' : 'running') : (story.resumeTo === 'genesis' ? 'genesis' : story.resumeTo === 'pitch' ? 'pitch' : 'setup'), resumeTo: undefined, error: null,
    // A world that could not be built gets a fresh set of attempts.
    ...(story.genesis ? { genesis: { ...story.genesis, attempts: 0 } } : {}) });
}

// Reset: the running story moves to the archive (still readable at /archive/...), and a new
// one begins, with a founding vote (mode 'genesis', the default) or from the built-in seed.
export function restartStory({ mode = 'genesis', minutes } = {}) {
  idle();
  const old = loadStory(SID());
  const length = minutes === undefined ? undefined : Number(minutes);
  if (length !== undefined && !(length >= 1 && length <= 10080)) throw bad('The founding vote must last between 1 minute and 7 days.', 400);
  if (old) {
    saveStory({ ...old, archivedAt: iso() });
    let name = `archive-${iso().replace(/\D/g, '').slice(0, 14)}`;
    while (existsSync(storyDir(name))) name = `archive-${String(Number(name.slice(8)) + 1).padStart(14, '0')}`;
    renameSync(storyDir(SID()), storyDir(name));
  }
  tallyCache.clear();
  genesisCache.at = 0;
  createStory(mode === 'seed' ? 'seed' : 'genesis', { ai: old?.ai, review: old?.review, pollMinutes: old?.pollMinutes, genesisMinutes: length });
}

// Director: stop the founding vote now and build the world from what is in (chance decides
// what nobody voted on).
export function closeGenesisNow() {
  idle();
  const story = loadStory(SID());
  if (story?.status !== 'genesis') throw bad('There is no founding vote running.');
  if (!story.genesis.result) closeGenesis(story, true);
  return dispatch('genesis', {}, runGenesis);
}

// ---- which model does which job --------------------------------------------------------------

function rolesView(story) {
  return {
    list: ROLES.map(role => ({ id: role.id, kind: role.kind, label: role.label, does: role.does, follows: role.follows || null, chosen: story?.ai?.[role.id] || '', model: modelOf(role.id, story?.ai || {}).id, from: modelOf(role.id, story?.ai || {}).from })),
    imageQuality: QUALITIES.includes(story?.ai?.imageQuality) ? story.ai.imageQuality : (config.imageQuality || ''),
  };
}

// The model in use for each job, by job id (also on /api/status, to see a swap land).
export const modelNames = () => Object.fromEntries(ROLES.map(role => [role.id, modelOf(role.id).id]));

// Director: choose the model for each job. An empty choice goes back to the default. Checked
// against OpenRouter's catalogue when it can be read, so a typo is refused here and not after
// three paid-for failures. Applies from the very next call, also inside a running job.
export async function setModels(raw) {
  if (!loadStory(SID())) throw bad('There is no story yet.');
  let choices;
  try { choices = checkChoices(raw?.models || {}, await catalogue()); } catch (error) { throw bad(error.message, 400); }
  saveStory({ ...loadStory(SID()), ai: choices });
}

// What can be chosen, with prices, for the desk. catalogue is null when OpenRouter cannot be reached.
export async function modelsView(force = false) {
  const known = await catalogue(force);
  return { modelRoles: rolesView(loadStory(SID())), catalogue: known, qualities: QUALITIES };
}

// ---- views ------------------------------------------------------------------------------------
// How often each chapter is read, so cost can be held against readership. A view is one reader
// opening one chapter; the same reader opening it again within half an hour is the same view.
// Readers are kept as salted hashes only.
const viewsFile = () => join(storyDir(SID()), 'views.json');
const VIEW_GAP = 30 * 60_000;
let viewsCache = null;
function loadViews() {
  const story = loadStory(SID());
  if (!viewsCache || viewsCache.story !== story?.createdAt) viewsCache = { story: story?.createdAt, data: readJson(viewsFile()) || {} };
  return viewsCache.data;
}
export function recordView(reader, address, n) {
  const story = loadStory(SID());
  const number = Number(n);
  if (!story || !Number.isInteger(number) || number < 1 || number > story.current) return false;
  const chapter = loadChapter(SID(), number);
  if (!chapter || (chapter.state !== 'open' && chapter.state !== 'closed')) return false;
  const who = reader || address;
  if (!who) return false;
  const key = createHash('sha256').update(`${story.seed}:view:${who}`).digest('hex').slice(0, 12);
  const views = loadViews();
  const row = views[number] || (views[number] = { views: 0, readers: {} });
  const last = row.readers[key] || 0;
  if (now() - last < VIEW_GAP) return false;
  if (!last && Object.keys(row.readers).length >= 20000) return false; // a flood of made-up readers stops counting
  row.readers[key] = now();
  row.views += 1;
  writeJson(viewsFile(), views);
  return true;
}
const viewsOf = n => { const row = loadViews()[n]; return { views: row?.views || 0, readers: row ? Object.keys(row.readers).length : 0 }; };

// ---- the cost page ------------------------------------------------------------------------------
// Every paid or failed call of the running story, with what it was for and what became of it.
const STAGES = [
  ['genesis', 'World-builder', 'text'], ['cast', 'Casting', 'text'], ['sheet', 'Cast sheet', 'art'], ['plan', 'Planner', 'text'], ['judge', 'Judge of realism', 'text'], ['level', 'Level designer', 'text'],
  ['write', 'Narrator', 'text'], ['check', 'Sceptical reader', 'text'], ['shot', 'Shot checker', 'text'], ['logic', 'Logic editor', 'text'], ['keep', 'Script supervisor (continuity)', 'text'], ['model', 'Figure sheet', 'art'], ['plate', 'Set painter', 'art'], ['paint', 'Painter', 'art'], ['repaint', 'Painter, again after a mistake', 'art'],
  ['look', 'Picture check', 'vision'], ['music', 'Composer', 'music'],
  ['novel-bible', 'Series bible', 'text'], ['novel-audit', 'Bible audit', 'text'], ['novel-chapter', 'Novelist', 'text'], ['novel-edit', 'Editor', 'text'], ['novel-revise', 'Revision (flagged passages)', 'text'],
  ['novel-adapt', 'Page cut', 'text'], ['novel-cutcheck', 'Cut checker', 'text'], ['novel-title', 'Chapter title', 'text'], ['novel-keep', 'Memory keeper', 'text'], ['novel-index', 'Index writer', 'text'], ['staging', 'Stager', 'text'], ['atlas', 'Cartographer', 'text'], ['map', 'Map painter', 'art'],
];
export function costReport() {
  const current = loadStory(SID());
  // The ledger outlives a story, so the report covers the running story and every archived one.
  const folders = [...(current ? [{ id: SID(), story: current, current: true }] : []), ...listArchive().map(old => ({ id: old.id, story: loadStory(old.id), current: false })).filter(folder => folder.story)];
  const byStart = new Map(folders.map(folder => [folder.story.createdAt, folder]));
  const notes = new Map();
  for (const note of readCostNotes()) notes.set(note.art, { ...(notes.get(note.art) || {}), ...note });
  const keptArt = new Map(); // "<story folder>:<art id>" -> thumbnail file
  const stories = folders.map(({ id, story, current: running }) => {
    const seen = running ? null : readJson(join(storyDir(id), 'views.json')) || {};
    const chapters = [];
    for (let n = 1; n <= (story.current || 0); n += 1) {
      const chapter = loadChapter(id, n);
      if (!chapter) continue;
      for (const image of chapter.images || []) if (image?.file) keptArt.set(`${id}:${image.file.replace(/\.[a-z]+$/, '')}`, image.variants?.[0]?.file || image.file);
      const views = running ? viewsOf(n) : { views: seen[n]?.views || 0, readers: Object.keys(seen[n]?.readers || {}).length };
      chapters.push({ n, title: chapter.script?.title || '', state: chapter.state, publishedAt: chapter.publishedAt || null, ...views, textModel: chapter.textModel || null });
    }
    return { key: story.createdAt, id, title: story.title, current: running, startedAt: story.createdAt, archivedAt: story.archivedAt || null, chapters };
  });
  const entries = readCosts(SID());
  const keyOf = entry => (byStart.has(entry.storyStarted) ? entry.storyStarted : 'other');
  // The last script written for a chapter is the one readers got; earlier ones were sent back or replaced.
  const lastWrite = new Map();
  entries.forEach((entry, index) => { if (entry.step === 'write' && entry.ok) lastWrite.set(`${keyOf(entry)}:${entry.chapter}`, index); });
  const jobs = {};
  const rows = entries.map((entry, index) => {
    const row = { ...entry, storyKey: keyOf(entry) };
    const folder = byStart.get(entry.storyStarted)?.id || SID();
    if (entry.job && !(entry.job in jobs)) { const job = getJob(entry.job); jobs[entry.job] = job ? { kind: job.kind, status: job.status, by: job.input?.by || null, rewrite: Boolean(job.input?.rewrite), startedAt: job.startedAt } : null; }
    if (entry.art) {
      const note = notes.get(entry.art);
      const thumb = keptArt.get(`${folder}:${entry.art}`) || note?.thumb || null;
      row.thumb = thumb ? `/media/${folder}/${thumb}` : null;
      row.flaws = note?.flaws || [];
      if (entry.step !== 'look' && entry.ok) {
        row.kept = keptArt.has(`${folder}:${entry.art}`);
        if (!row.kept) row.lost = note?.kept === false ? note.why : row.flaws.length ? 'painted again after a mistake' : 'the chapter was made again, or the job stopped before this picture was saved';
      }
    } else if (entry.step === 'write' && entry.ok) {
      row.kept = lastWrite.get(`${row.storyKey}:${entry.chapter}`) === index;
      if (!row.kept) row.lost = 'sent back or written again';
    }
    return row;
  });
  if (rows.some(row => row.storyKey === 'other')) stories.push({ key: 'other', id: null, title: 'Calls outside any kept story', current: false, startedAt: null, archivedAt: null, chapters: [] });
  return {
    story: current ? { title: current.title, createdAt: current.createdAt, current: current.current } : null,
    stages: STAGES.map(([id, label, kind]) => ({ id, label, kind })),
    entries: rows, jobs, stories, chapters: stories.find(story => story.current)?.chapters || [], summary: costSummary(), modelRoles: rolesView(current), time: iso(),
  };
}

// ---- the pipeline view ---------------------------------------------------------------------------
// Every generation run, newest first, and one run step by step: what each model was sent, what it
// answered, and what the code decided. Runs made since the trace exists (trace.mjs) carry the full
// transcripts; older ones are rebuilt from the cost ledger, which knows the calls but not the words.
// Covers the running story and every archived one.
const PIPELINE_STAGES = [['tally', 'Votes and dice', 'code'], ...STAGES, ['publish', 'Publish', 'code']];
const RUN_KINDS = { trial: 'Side-by-side trial', founding: 'Founding vote options', genesis: 'World and pitch', setup: 'Cast and chapter 1', chapter: 'Chapter', repaint: 'Repaint', soundtrack: 'Soundtrack', cast: 'Character sheets', relayout: 'Lettering check', bench: 'Consistency benchmark' };

function storiesByStart() {
  const current = loadStory(SID());
  const folders = [...(current ? [{ id: SID(), story: current }] : []), ...listArchive().map(old => ({ id: old.id, story: loadStory(old.id) })).filter(folder => folder.story), ...(loadStory(BENCH_ID) ? [{ id: BENCH_ID, story: loadStory(BENCH_ID) }] : [])];
  return new Map(folders.map(folder => [folder.story.createdAt, { folder: folder.id, title: folder.story.title, running: folder.id === SID(), current: folder.story.current || 0 }]));
}
const ledgerKey = (entry, index) => entry.job || `old-${entry.storyStarted || 'none'}-${entry.chapter ?? 'setup'}`;
// Ledger lines grouped into runs: by job, or (before jobs were written down) by story and chapter.
function ledgerRuns(entries) {
  const groups = new Map();
  entries.forEach((entry, index) => {
    const key = ledgerKey(entry, index);
    if (!groups.has(key)) groups.set(key, { first: index, entries: [] });
    groups.get(key).entries.push(entry);
  });
  return groups;
}
const ledgerId = (key, group) => (/^[0-9]{8}-[0-9a-f]{8}$/.test(key) ? key : `old-${group.first}`);

function decorate(run, stories) {
  const story = stories.get(run.storyStarted);
  const kind = RUN_KINDS[run.kind] || run.kind;
  const what = run.kind === 'chapter' || run.kind === 'repaint' ? `${run.input?.rewrite ? 'Rewrite of chapter' : run.kind === 'repaint' ? (run.input?.panel ? `Repaint of panel ${run.input.panel}, chapter` : 'Repaint of chapter') : 'Chapter'} ${run.chapter ?? run.input?.chapter ?? '?'}` : run.kind === 'setup' && run.chapter ? 'Cast and chapter 1' : kind;
  return { ...run, label: what, storyTitle: story?.title || run.storyTitle || (run.storyStarted ? 'A story that was not kept' : 'Before a story existed'), media: `/media/${story?.folder || SID()}/`, by: run.input?.by || 'clock' };
}

export function pipelineList() {
  const stories = storiesByStart();
  const traced = trace.listRuns(id => getJob(id)?.status || 'lost');
  const have = new Set(traced.map(run => run.id));
  const older = [];
  for (const [key, group] of ledgerRuns(readCosts(SID()))) {
    const id = ledgerId(key, group);
    if (have.has(id)) continue;
    const job = id === key ? getJob(id) : null;
    const first = group.entries[0], last = group.entries.at(-1);
    const chapters = [...new Set(group.entries.map(entry => entry.chapter).filter(n => n != null))];
    older.push({
      id, kind: job?.kind || (chapters.length ? 'chapter' : 'genesis'), input: job?.input || {}, storyStarted: first.storyStarted || null, storyTitle: null, chapter: chapters.at(-1) ?? null,
      startedAt: job?.startedAt || new Date(Date.parse(first.at) - (first.ms || 0)).toISOString(), endedAt: last.at, lastAt: last.at, status: job?.status === 'error' ? 'error' : job?.status === 'lost' ? 'lost' : 'done', error: job?.error || null,
      calls: group.entries.length, failed: group.entries.filter(entry => !entry.ok).length, open: 0, costUsd: Math.round(group.entries.reduce((total, entry) => total + (entry.costUsd || 0), 0) * 1e6) / 1e6,
      steps: [...new Set(group.entries.map(entry => entry.step))], recorded: false,
    });
  }
  const runs = [...traced, ...older].map(run => decorate(run, stories)).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  return { runs, stages: PIPELINE_STAGES.map(([id, label, kind]) => ({ id, label, kind })), jobRunning: leaseAlive(), time: iso() };
}

export function pipelineRun(id, after = 0) {
  const stories = storiesByStart();
  const found = trace.readRun(id, after);
  if (found?.run) {
    let run = found.run;
    if (run.status === 'running') { const status = getJob(id)?.status || 'lost'; if (status !== 'running') run = { ...run, status: status === 'done' ? 'done' : 'lost', endedAt: run.lastAt }; }
    const story = stories.get(run.storyStarted);
    // What can still be changed from the desk: only the running story's newest chapter is open to it.
    const chapter = story?.running && run.chapter != null ? loadChapter(SID(), run.chapter) : null;
    return { run: { ...decorate(run, stories), chapterState: chapter?.state || null, newest: Boolean(story?.running && run.chapter === story.current), hasVotes: chapter?.script && chapter.state === 'open' ? hasVotes(chapter) : false }, events: found.events, next: found.next, jobRunning: leaseAlive(), time: iso() };
  }
  // No transcript on file: rebuild the steps from the ledger, with what the chapter kept.
  const report = costReport();
  const groups = ledgerRuns(report.entries);
  const hit = [...groups].find(([key, group]) => ledgerId(key, group) === String(id));
  if (!hit) return null;
  const run = pipelineList().runs.find(item => item.id === String(id));
  if (!run) return null;
  const events = [{ t: 'run', id: run.id, at: run.startedAt, kind: run.kind, input: run.input }];
  hit[1].entries.forEach((entry, index) => {
    const seq = index + 1;
    events.push({ t: 'call', seq, at: new Date(Date.parse(entry.at) - (entry.ms || 0)).toISOString(), chapter: entry.chapter ?? null, step: entry.step, role: entry.role || null, api: entry.api, model: entry.requestedModel || entry.model, panel: entry.panel, round: entry.round, art: entry.art, why: entry.why, request: null });
    events.push({ t: 'done', seq, at: entry.at, ok: entry.ok, model: entry.model, costUsd: entry.costUsd, promptTokens: entry.promptTokens, completionTokens: entry.completionTokens, ms: entry.ms, error: entry.error, response: null });
    if (entry.thumb || entry.kept != null || entry.flaws?.length) events.push({ t: 'mark', seq, at: entry.at, ...(entry.thumb ? { src: entry.thumb } : {}), ...(entry.flaws?.length ? { flaws: entry.flaws } : {}), ...(entry.kept != null ? { verdict: entry.kept ? 'kept' : 'discarded', why: entry.kept ? 'This is what readers got.' : `Not used: ${entry.lost}.` } : {}) });
  });
  const story = stories.get(run.storyStarted);
  const chapter = story && run.chapter != null ? loadChapter(story.folder, run.chapter) : null;
  if (chapter?.script) events.push({ t: 'note', at: run.endedAt, chapter: run.chapter, step: 'publish', title: 'What the chapter kept', text: 'The prompts and replies of this run were not recorded. This is what is stored with the chapter: the courses the planner proposed with the judge\'s pick, and the script readers got.', data: { ...(chapter.chosen ? { decided: chapter.chosen } : {}), ...(chapter.plan ? { plan: chapter.plan } : {}), script: chapter.script } });
  events.push({ t: 'end', at: run.endedAt, status: run.status, error: run.error });
  const from = Number.isInteger(after) && after > 0 ? after : 0;
  return { run: { ...run, chapterState: story?.running ? chapter?.state || null : null, newest: Boolean(story?.running && run.chapter === story.current), hasVotes: false }, events: events.slice(from), next: events.length, jobRunning: leaseAlive(), time: iso() };
}

// Cast sheets were once all called sheet.jpg. Media is cached for a year, so a browser that had
// seen an earlier story's sheet kept showing it for the next one. Give a sheet with the old
// name a name of its own, once, when the server starts.
try {
  const story = loadStory(SID());
  if (story?.sheet && /^sheet\.[a-z0-9]+$/.test(story.sheet.file)) {
    const file = story.sheet.file.replace('sheet.', `sheet-${randomBytes(3).toString('hex')}.`);
    renameSync(join(storyDir(SID()), 'img', story.sheet.file), join(storyDir(SID()), 'img', file));
    saveStory({ ...story, sheet: { ...story.sheet, file } });
  }
} catch (error) { console.error('renaming the cast sheet failed', error); }

// ---- genre previews ------------------------------------------------------------------------
// A dry run of what a genre produces with the real models: a pitch (world-builder) and a first
// chapter's words (course + narrator, no floor plan, no paint), saved to a file and never to a
// story. About $0.05 to $0.10 each. Lets the director compare genres before founding a story.
const previewFile = () => join(config.dataDir, 'genre-previews.json');
export const genrePreviews = () => readJson(previewFile()) || { previews: [] };
export function startGenrePreview({ genre, picks = {} } = {}) {
  if (!GENRES[genre]) throw bad(`Unknown genre. One of: ${GENRE_IDS.join(', ')}`, 400);
  const id = `${genre}-${randomBytes(3).toString('hex')}`;
  const save = entry => { const all = genrePreviews(); writeJson(previewFile(), { previews: [entry, ...all.previews.filter(item => item.id !== id)].slice(0, 30) }); };
  save({ id, genre, state: 'running', at: iso() });
  (async () => {
    let cost = 0;
    try {
      const choices = QUESTIONS.filter(question => !['character', 'opening'].includes(question.id)).map(question => {
        const option = question.id === 'genre' ? question.options.find(item => item.genre === genre) : question.options[picks[question.id]] || question.options[Math.floor(Math.random() * question.options.length)];
        return { id: question.id, title: question.title, prompt: question.prompt, ...option };
      });
      const built = builderPrompt(choices, '', [], {});
      const made = await chatJson({ step: 'genesis', ...built, maxTokens: 24000, reasoning: 'low' });
      cost += made.cost;
      const bible = validateBible(made.value);
      const story = { ...bible, id: 'preview', genre, facts: [], marks: [], extras: {}, state: null, coldOpen: false, totalChapters: null };
      const prompt = narratorPrompt(story, { n: 1 });
      let plan = null;
      try { const course = await chatJson({ step: 'plan', ...coursePrompt(prompt.user), maxTokens: 3000, temperature: 0.8, model: CHEAP_MODEL }); cost += course.cost; plan = cleanCourse(course.value); } catch {}
      const user = plan?.course ? `${prompt.user}\n\nTHE COURSE OF THIS CHAPTER, chosen as what would most plausibly happen. Follow it:\n${plan.course}` : prompt.user;
      const written = await chatJson({ system: prompt.system, user, reasoning: 'low' });
      cost += written.cost;
      const script = validateScript(written.value, { last: false, strict: false, tempo: prompt.tempo, asking: prompt.asking, layout: prompt.layout });
      save({
        id, genre, state: 'done', at: iso(), cost,
        choices: choices.map(choice => `${choice.title}: ${choice.label}`),
        pitch: { title: bible.title, tagline: bible.tagline, concept: bible.concept, objective: bible.objective, opposition: bible.opposition, opening: bible.opening, cast: bible.cast.map(member => `${member.name} (${member.role}): ${member.nature}`) },
        course: plan ? { courses: plan.courses, pick: plan.pick } : null,
        chapter: { title: script.title, kind: script.kind, tempo: script.tempo, panels: script.panels.map(panel => ({ picture: panel.picture, caption: panel.caption, lines: panel.lines })), questions: (script.questions || []).map(ask => ({ about: ask.about, options: ask.options.map(option => option.label) })) },
      });
    } catch (error) {
      save({ id, genre, state: 'failed', at: iso(), cost, error: String(error.message || error).slice(0, 400) });
    }
  })();
  return { id };
}

// ---- the writers' room: prose drafts (server/novel.mjs) ----------------------------------------
// A text-only draft of a story: a series bible and its first chapters as prose, written and edited
// on the real models, saved under drafts/ and never touching the live story. Readable at /drafts.
const draftDir = () => join(config.dataDir, 'drafts');
const draftFile = id => join(draftDir(), `${id}.json`);
// A draft whose file has not changed for 25 minutes while it says running was lost (the instance
// was replaced mid-run); it is shown as stalled.
const stalled = (draft, file) => { try { return draft.state === 'running' && now() - statSync(file).mtimeMs > 25 * 60_000 ? { ...draft, state: 'stalled' } : draft; } catch { return draft; } };
export function novelDrafts() {
  if (!existsSync(draftDir())) return { drafts: [] };
  const drafts = readdirSync(draftDir()).filter(name => name.endsWith('.json')).map(name => { const file = join(draftDir(), name); const draft = readJson(file); return draft ? stalled(draft, file) : null; }).filter(Boolean)
    .map(draft => ({ id: draft.id, state: draft.state, at: draft.at, title: draft.bible?.title || null, premise: draft.bible?.premise || null, genre: draft.genre, audience: draft.audience, model: draft.model, chapters: (draft.chapters || []).length, words: (draft.chapters || []).reduce((sum, chapter) => sum + (chapter.words || 0), 0), cost: draft.cost || 0, error: draft.error || null, from: draft.from }))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return { drafts };
}
export function novelDraft(id) {
  if (!/^[a-z0-9-]{4,60}$/.test(String(id))) throw bad('No such draft.', 404);
  const draft = readJson(draftFile(id));
  if (!draft) throw bad('No such draft.', 404);
  return stalled(draft, draftFile(id));
}
export function startNovelDraft({ genre = null, audience = 'adult', chapters = 3, model = null, from = 'live', note = '', choices: given = null, edit = true } = {}) {
  const count = Math.max(1, Math.min(6, Number(chapters) || 3));
  let choices = Array.isArray(given) ? given.map(item => String(item).slice(0, 300)).filter(Boolean).slice(0, 16) : [];
  let pickedGenre = GENRES[genre] ? genre : null;
  if (!choices.length && from === 'live') {
    const story = loadStory(SID());
    try { choices = story?.genesis?.result ? chosenOf(story).filter(choice => choice.id !== 'style').map(choice => `${choice.title} (${choice.prompt}) ${choice.label}${choice.detail ? `. ${choice.detail}` : ''}`) : []; } catch { choices = []; }
    pickedGenre = pickedGenre || (GENRES[story?.genre] ? story.genre : null);
  }
  if (!choices.length) {
    choices = QUESTIONS.filter(question => !['character', 'opening', 'style', 'genre'].includes(question.id)).map(question => { const option = question.options[Math.floor(Math.random() * question.options.length)]; return `${question.title} (${question.prompt}) ${option.label}. ${option.detail}`; });
    from = 'random';
  }
  if (pickedGenre && !choices.some(line => line.startsWith('The genre'))) choices.unshift(`The genre: ${GENRES[pickedGenre].label}. ${GENRES[pickedGenre].detail}`);
  const id = `${new Date(now()).toISOString().slice(0, 10)}-${randomBytes(3).toString('hex')}`;
  mkdirSync(draftDir(), { recursive: true });
  const chosenModel = cleanModelId(model) || null;
  const base = { id, state: 'running', at: iso(), genre: pickedGenre, audience: audienceOf(audience), model: chosenModel || modelOf('text').id, from, choices, note: String(note || '').slice(0, 1000), planned: count };
  writeJson(draftFile(id), base);
  (async () => {
    try {
      const done = await writeDraft({ choices, genre: pickedGenre, audience: base.audience, note: base.note, chapters: count, model: chosenModel, cheapModel: CHEAP_MODEL, edit: edit !== false }, { save: partial => writeJson(draftFile(id), { ...base, ...partial }) });
      writeJson(draftFile(id), { ...base, ...done, state: 'done', finishedAt: iso() });
    } catch (error) {
      const partial = readJson(draftFile(id)) || base;
      writeJson(draftFile(id), { ...partial, state: 'failed', error: String(error.message || error).slice(0, 400), finishedAt: iso() });
    }
  })();
  return { id };
}

// ---- novel mode: the live story written prose first (server/novel.mjs) ------------------------
// Lorentz 2026-12-13: run a real story on the writers' room, readable on the normal reader, with
// no paint for now. The founding builds a series bible (audited for holes) instead of the comic
// bible; each chapter is prose written from what readers voted, then cut into panels whose
// pictures are described, not painted, and closed with three questions.

async function runNovelSetup({ owner, log }) {
  let story = loadStory(SID());
  if (!progress) startProgress('founding', ['world', 'write', 'publish']);
  if (!story.novel.bible) {
    phase('world');
    mark(null, 'genesis');
    const made = await buildBible({ choices: story.novel.choices, genre: story.genre || null, audience: story.novel.audience, note: story.novel.note || '', model: story.novel.model || null, resume: story.novel.building || null }, {
      onStage: (stage, state) => { fence(owner); const fresh = loadStory(SID()); saveStory({ ...fresh, novel: { ...fresh.novel, building: state } }); },
    });
    fence(owner);
    log({ step: 'novel-bible', ok: true, cost: made.cost, holes: made.audit?.problems?.length || 0 });
    traceNote('The series bible', `Built from the founding choices; the hole-check found ${made.audit?.problems?.length || 0} hole(s)${made.audit?.rebuilt ? ' and the bible was rebuilt to close them' : ''}.`, { audit: made.audit });
    story = { ...loadStory(SID()), ...novelCard(made.bible), novel: { ...story.novel, building: null, bible: made.bible, audit: made.audit, memory: null } };
    saveStory(story);
  }
  if (!loadChapter(SID(), 1)) saveChapter(SID(), { n: 1, state: 'generating', attempts: 0, errors: [], createdAt: iso(), chosen: null });
  saveStory({ ...withStatus(loadStory(SID()), 'running'), current: 1 });
  return runChapter({ owner, log });
}

// What the reader page shows of the bible: the title, a blurb without spoilers, and the leads by
// their ordinary lives. The premise, the truth and the why-chains stay with the writers.
const novelCard = bible => ({
  title: bible.title, tagline: '', concept: bible.blurb || '', objective: '', stakes: '', premise: '', backstory: '', opening: '',
  look: NOVEL_LOOK, sheet: null, sheetWanted: true, world: [bible.world.setting].filter(Boolean), rules: bible.world.rules,
  cast: bible.cast.map(member => ({ name: member.name, role: member.role === 'companion' ? 'companion' : 'lead', look: member.look, nature: member.life || member.gifts || '' })),
});

// The world map (server/atlas.mjs) as it stood before chapter n: the previous chapter's, so a
// rewrite of a chapter starts from the map without that chapter's own additions.
function atlasBefore(story, n) {
  for (let i = n - 1; i >= 1; i -= 1) { const map = loadChapter(SID(), i)?.script?.atlas?.map; if (map) return map; }
  return n > 1 ? story.novel?.atlas || null : null;
}
// The cartographer: one cheap call after the pages are cut. A failure leaves the map as it was
// and the chapter goes on without reveals. Returns { atlas: { map, pages } | null, cost }.
async function drawAtlas(bible, before, panels, n) {
  const painted = Object.keys(loadStory(SID())?.novel?.atlasArt?.maps || {});
  const asked = cartographerPrompt({ setting: bible.world?.setting || '', home: bible.world?.home || [], atlas: before, pages: panels.map(panel => panel.caption), n, painted });
  const ask = { step: 'atlas', ...asked, maxTokens: 12000, temperature: 0.3, reasoning: 'low', model: modelOf('plan').from === 'story' ? modelOf('plan').id : CHEAP_MODEL };
  let cost = 0;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const reply = await chatJson(attempt ? { ...ask, user: `${ask.user}\n\nReply with the complete JSON object only.` } : ask);
      cost += reply.cost;
      const merged = mergeAtlas(before, reply.value, { n, pageCount: panels.length, texts: panels.map(panel => panel.caption), fixed: painted });
      if (!merged.atlas.places.length) throw new Error('the map came back empty');
      traceNote('The world map', `${merged.atlas.places.length} places on ${merged.atlas.maps.length} map(s); this chapter shows ${merged.pages.reduce((sum, page) => sum + page.reveal.length, 0)} thing(s) for the first time.`, { pages: merged.pages });
      return { atlas: { map: merged.atlas, pages: merged.pages }, cost };
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      if (attempt) { traceNote('The world map', `Not drawn: ${String(error.message || error).slice(0, 200)}`); return { atlas: null, cost }; }
    }
  }
  return { atlas: null, cost };
}

// The map's paintings (server/atlas-art.mjs): the land of every map readers can open, painted
// once from a colour layout of the map's own coordinates, and one sheet of 16 place icons cut
// apart. Only what is missing (or a map whose land changed) is painted. Failures are logged and
// the reader falls back to the drawn map. Returns the cost.
async function paintAtlasArt(atlas, upTo = Infinity) {
  if (!atlas?.places?.length) return 0;
  let cost = 0;
  const story = loadStory(SID());
  const art = { maps: {}, icons: null, ...(story.novel?.atlasArt || {}) };
  const dir = join(storyDir(SID()), 'img');
  const open = atlas.maps.filter(map => map.id === 'region' || atlas.places.some(place => place.id === map.id && place.n != null && place.n <= upTo));
  for (const map of open) {
    const land = landOf(atlas, map.id);
    if (art.maps[map.id]?.land === land) continue;
    try {
      const layout = layoutPicture(atlas, map.id);
      const made = await paint({ step: 'map', prompt: mapPrompt({ atlas, mapId: map.id, setting: story.novel?.bible?.world?.setting || '' }), references: [{ bytes: layout, mediaType: 'image/jpeg', what: `the colour layout of the ${map.id} map` }], aspectRatio: '1:1', tag: { map: map.id } });
      cost += made.cost;
      const base = `map-${map.id}-${randomBytes(3).toString('hex')}`;
      writeBytes(join(dir, `${base}.${made.ext}`), made.bytes);
      const copy = makeCopy(made.bytes, 1024, 1024, 86);
      if (copy) writeBytes(join(dir, `${base}-1024.jpg`), copy.bytes);
      art.maps[map.id] = { file: copy ? `${base}-1024.jpg` : `${base}.${made.ext}`, original: `${base}.${made.ext}`, land, at: iso() };
      markCall(made.span, { file: `${base}.${made.ext}`, verdict: 'kept', why: `The painted land of the ${map.id} map.` });
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      traceNote('The map could not be painted', `${map.id}: ${String(error.message || error).slice(0, 200)}`);
    }
  }
  if (!art.icons) {
    try {
      const made = await paint({ step: 'map', prompt: iconSheetPrompt({ look: story.look || '' }), aspectRatio: '1:1', tag: { icons: true } });
      cost += made.cost;
      const base = `map-icons-${randomBytes(3).toString('hex')}`;
      writeBytes(join(dir, `${base}.${made.ext}`), made.bytes);
      const cells = cutGrid(made.bytes, { rows: 4, cols: 4, aspect: 1 }) || [];
      if (cells.length === ICONS.length) {
        art.icons = Object.fromEntries(ICONS.map(([kind], index) => {
          const small = makeCopy(cells[index].bytes, 160, 160, 88);
          const file = `${base}-${kind}.jpg`;
          writeBytes(join(dir, file), small ? small.bytes : cells[index].bytes);
          return [kind, file];
        }));
        art.iconSheet = `${base}.${made.ext}`;
      }
      markCall(made.span, { file: `${base}.${made.ext}`, verdict: art.icons ? 'kept' : 'not cut', why: 'The sheet of map icons, cut into 16.' });
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      traceNote('The map icons could not be painted', String(error.message || error).slice(0, 200));
    }
  }
  const fresh = loadStory(SID());
  saveStory({ ...fresh, novel: { ...fresh.novel, atlasArt: art } });
  return cost;
}
// Where the reader finds the paintings.
const atlasArtView = (story, id, atlas) => {
  const art = story.novel?.atlasArt;
  if (!atlas || !art) return atlas;
  const url = file => `/media/${id}/${file}`;
  return { ...atlas, art: Object.fromEntries(Object.entries(art.maps || {}).filter(([mapId]) => atlas.maps.some(map => map.id === mapId)).map(([mapId, item]) => [mapId, url(item.file)])), icons: art.icons ? Object.fromEntries(Object.entries(ICON_OF).map(([kind, icon]) => [kind, url(art.icons[icon])])) : null };
};

async function writeNovel(story, chapter) {
  const novel = story.novel;
  if (!novel?.bible) throw new Error('this story has no series bible');
  const previous = chapter.n > 1 ? loadChapter(SID(), chapter.n - 1) : null;
  const chosen = chapter.chosen;
  const events = [
    ...(chosen ? (chosen.picks?.length ? chosen.picks.map(pick => `- ${pick.label}`) : [`- ${chosen.label}${chosen.detail ? `: ${chosen.detail}` : ''}`]) : []),
    ...(chosen?.outcome ? [`FORTUNE: ${chosen.outcome}`] : []),
    ...([story.direction, story.nextNote].filter(Boolean).map(line => `- ${line}`)),
  ].join('\n');
  const model = novel.model || null;
  const before = atlasBefore(story, chapter.n);
  // The floor plan the last chapter ended on, so the prose keeps its rooms and doors.
  const scene = sceneBefore(story, chapter);
  const inUse = scene && story.levels?.[scene.level] ? story.levels[scene.level] : null;
  const geography = [atlasBrief(before), inUse ? `\nWhere the last chapter ended, drawn as a floor plan (keep its rooms and doors as they are if the chapter stays here):\n${levelBrief(inUse, { start: scene.who, before: chapter.n })}` : ''].filter(Boolean).join('\n');
  // Every finished step is kept on the chapter (chapter.partial), so a job that is lost or
  // stopped and started again never pays for it twice.
  const keep = (key, value) => { const fresh = loadChapter(SID(), chapter.n); saveChapter(SID(), { ...fresh, partial: { ...(fresh.partial || {}), [key]: value } }); return value; };
  const done = loadChapter(SID(), chapter.n)?.partial || {};
  if (Object.keys(done).length) traceNote('Kept from the last attempt', `${Object.keys(done).map(key => ({ written: 'the prose (written, edited, revised)', adapted: 'the pages (cut and checked)', indexed: 'the index entries', kept: 'the reader\'s memory', mapped: 'the map', staged: 'the floor plan and staging' }[key] || key)).join(', ')} come from the attempt before; they are not paid for again.`);
  // The editor and the page cut run on their own jobs' models (Models tab), not the writer's.
  const reused = value => ({ ...value, cost: 0 });
  const written = done.written ? reused(done.written) : keep('written', await writeChapterProse(novel.bible, { n: chapter.n, memory: novel.memory, previous: previous?.script?.prose ? tailOf(previous.script.prose) : '', audience: novel.audience, genre: story.genre || null, events, model, geography, people: story.extras || {} }));
  const last = isLast(story, chapter.n);
  const adapted = done.adapted ? reused(done.adapted) : keep('adapted', await cutChecked(novel.bible, written.prose, { n: chapter.n, last }));
  const kept = done.kept ? reused(done.kept) : keep('kept', await keepMemory(written.prose, { n: chapter.n, title: written.title, memory: novel.memory, model: CHEAP_MODEL }));
  const indexed = done.indexed ? reused(done.indexed) : keep('indexed', await indexPages(story, adapted.panels, chapter.n));
  const mapped = done.mapped ? reused(done.mapped) : keep('mapped', await drawAtlas(novel.bible, before, adapted.panels, chapter.n));
  const staged = done.staged ? reused(done.staged) : keep('staged', await stageNovel(story, chapter, written.prose, adapted.panels, scene));
  // A newly found settlement gets its map painted now (once); known maps cost nothing.
  const mapArt = mapped.atlas ? await paintAtlasArt(mapped.atlas.map, chapter.n).catch(error => { if (error instanceof LeaseLost) throw error; return 0; }) : 0;
  traceNote('The chapter, prose first', `${written.words} words${written.review?.firstDraftWords ? `, revised once after the editor's notes (first draft ${written.review.firstDraftWords} words)` : ''}; cut into ${adapted.panels.length} panels.`, { review: written.review });
  const script = {
    novel: true, title: written.title || `Chapter ${chapter.n}`, prose: written.prose, words: written.words, review: written.review,
    panels: adapted.panels, questions: adapted.questions, options: [], kind: adapted.kind, state: adapted.state,
    facts: adapted.facts, consequences: adapted.consequences, extras: adapted.extras || [], layout: 'wide-top', memory: kept.memory,
    ...(mapped.atlas ? { atlas: mapped.atlas } : {}),
    ...(staged.level ? { panels: staged.panels, changes: staged.changes } : {}),
    index: indexed.index || [],
  };
  return { script, model: written.model, cost: written.cost + adapted.cost + kept.cost + mapped.cost + mapArt + staged.cost + (indexed.cost || 0), note: story.nextNote || null, plan: null, level: staged.level, levelLink: staged.link, sceneStart: scene || null, checks: null };
}

// The index at the back of the book (server/glossary.mjs): up to three obscure things the chapter
// turns on, explained objectively. One cheap call; a failure leaves the chapter without entries.
const pageWords = panel => [panel.caption, ...(panel.lines || []).map(line => `${line.speaker}: "${line.text}"`), panel.after].filter(Boolean).join('\n');
function indexBefore(n) {
  const entries = [];
  for (let i = 1; i < n; i += 1) entries.push(...(loadChapter(SID(), i)?.script?.index || []));
  return entries;
}
async function indexPages(story, panels, n) {
  const pages = panels.map(panel => ({ text: pageWords(panel), picture: panel.picture || '' }));
  const made = await writeIndex({ pages, known: knownTerms(indexBefore(n)), n, audience: story.novel?.audience || 'adult' }, { call: chatJson });
  if (made.span) markCall(made.span, { verdict: 'kept', why: made.index.length ? `Index entries: ${made.index.map(entry => entry.term).join(', ')}.` : 'Nothing obscure enough for the index in this chapter.' });
  traceNote('The index', made.error ? `No entries: ${made.error}` : made.index.length ? `${made.index.length} entr${made.index.length === 1 ? 'y' : 'ies'}: ${made.index.map(entry => entry.term).join(', ')}.` : 'Nothing obscure enough for the index.', { index: made.index });
  return { index: made.index, cost: made.cost };
}

// The page cut (a mid-price model) and the cut checker behind it (strong): the checker compares
// the pages with the prose and rewrites a page a reader would misread.
async function cutChecked(bible, prose, { n, last }) {
  const adapted = await adaptChapter(bible, prose, { n, last, people: loadStory(SID())?.extras || {} });
  const checked = await checkCut(prose, adapted.panels, { n });
  const fixed = checked.problems.filter(item => item.fixed);
  if (checked.span) markCall(checked.span, checked.problems.length
    ? { verdict: fixed.length ? 'fixed' : 'flawed', why: `${checked.problems.length} problem(s) with the pages${fixed.length ? `, ${fixed.length} page field(s) rewritten` : ''}: ${checked.problems.slice(0, 3).map(item => `page ${item.page}: ${item.problem}`).join('; ')}` }
    : { verdict: 'passed', why: 'The pages tell the chapter in the right order, with the right people in each picture.' });
  if (checked.problems.length) traceNote('Cut checker: pages set straight', `The pages were read against the prose; ${fixed.length} of ${checked.problems.length} problem(s) were fixed by rewriting the page.`, { problems: checked.problems });
  return { ...adapted, panels: checked.panels, cost: adapted.cost + checked.cost, cutCheck: { problems: checked.problems, ...(checked.error ? { error: checked.error } : {}) } };
}

// Floor plans for a prose-first chapter (Lorentz 2026-12-14: levels were "quite a strong tool,
// so we should keep it"). The prose comes first, so the level designer draws the place from the
// written chapter, and one more call stages every pictured page on the plan: where the camera
// stands and where everyone is. Code checks the staging (moves only through doors, camera side,
// faces) and sends it back once. Like the comic pipeline, a failure never blocks the chapter.
const NOVEL_STAGING = [
  'You are the stager of an illustrated book. The chapter is already written and cut into pages; some pages carry a picture. The user message holds the floor plan of the place where the chapter happens, the prose, and the pages. Do not change the story.',
  'For every page that has a picture, give its "stage" on the plan, following these rules:',
  STAGING_RULES.split('\n').filter(line => !/"changes" \(top level\)/.test(line)).slice(1).join('\n'),
  '- Follow the prose: whoever the prose puts in a room is there; whoever has left is "gone". Use the names exactly as the pages and the prose use them.',
  '- You may rewrite a page\'s "picture" only where it disagrees with the plan (a door on the wrong side, someone in the wrong room); otherwise send it back unchanged. Keep it under 400 characters.',
  '- "changes": lasting physical changes the chapter made to the place: [ { "area": "area id", "spot": "...", "what": "plain words" } ]. Empty when there are none.',
  'Reply with one JSON object only: { "pages": [ { "page": 1, "picture": "", "stage": { "camera": { "area": "", "spot": "", "facing": "" }, "who": [ { "name": "", "area": "", "spot": "", "facing": "", "heading": "" } ] }, "size": "wide | full | medium | close | detail" } ], "changes": [] } with one entry per pictured page, "page" counted from 1 over all pages.',
].join('\n');
async function stageNovel(story, chapter, prose, panels, scene) {
  let cost = 0;
  try {
    const designed = await designLevel(story, chapter, String(prose).slice(0, 7000), scene);
    cost += designed.cost;
    const level = designed.level;
    if (!level) return { level: null, link: null, panels, changes: [], cost };
    const pictured = panels.map((panel, index) => (panel.picture ? index : -1)).filter(index => index >= 0);
    if (!pictured.length) return { level, link: designed.link || null, panels, changes: [], cost };
    const heroes = (story.cast || []).map(member => member.name);
    const pages = panels.map((panel, index) => `${index + 1}.${panel.picture ? ` PICTURE: ${panel.picture}` : ' (no picture)'}\n${String(panel.text || '').slice(0, 600)}${(panel.lines || []).map(line => `\n${line.speaker}: ${line.text}`).join('')}`).join('\n\n');
    const user = `${levelBrief(level, { start: designed.start, before: chapter.n })}\n\nTHE PROSE:\n${String(prose).slice(0, 12000)}\n\nTHE PAGES:\n${pages}`;
    let complaint = '', best = null;
    for (let round = 0; round < 2; round += 1) {
      let reply;
      try { reply = await chatJson({ step: 'staging', model: CHEAP_MODEL, system: NOVEL_STAGING, user: complaint ? `${user}\n\nYour previous staging was refused: ${complaint}. Send the full corrected JSON.` : user, maxTokens: 6000, temperature: 0.3, reasoning: 'low', tag: { round: round + 1 } }); } catch { break; }
      cost += reply.cost;
      const given = Array.isArray(reply.value?.pages) ? reply.value.pages : [];
      const problems = [];
      const rows = pictured.map(index => given.find(item => Number(item?.page) === index + 1) || null);
      const stages = rows.map((row, at) => cleanStage(row?.stage, level, problems, `page ${pictured[at] + 1}: `));
      const pictures = rows.map((row, at) => text(row?.picture, 400) || panels[pictured[at]].picture);
      const sizes = rows.map(row => (['wide', 'full', 'medium', 'close', 'detail'].includes(row?.size) ? row.size : 'wide'));
      const checked = checkStaging(level, stages, { start: designed.start, heroes, pictures, sizes });
      const all = [...problems, ...checked.problems.map(problem => problem.replace(/panel (\d+)/g, (_, k) => `page ${pictured[Number(k) - 1] + 1}`))];
      const made = panels.map(panel => ({ ...panel }));
      pictured.forEach((index, at) => { made[index].picture = pictures[at]; if (checked.stages[at]) made[index].stage = checked.stages[at]; made[index].shot = { ...(made[index].shot || {}), size: sizes[at] }; });
      best = { panels: made, changes: cleanChanges(reply.value?.changes, level), problems: all };
      markCall(reply.span, all.length ? { verdict: round ? 'accepted' : 'rejected', why: `${all.length} problem(s) with the staging: ${all.slice(0, 4).join('; ')}` } : { verdict: 'accepted', why: `Every pictured page is staged on "${level.name}".` });
      if (!all.length) break;
      complaint = all.slice(0, 6).join('; ');
    }
    if (!best) { traceNote('No staging for this chapter', 'The stager did not answer, so the pictures keep their descriptions alone; the floor plan is kept.', null, 'level'); return { level, link: designed.link || null, panels, changes: [], cost }; }
    if (best.problems.length) traceNote('Staging kept with problems', 'The staging still broke some rules after one correction; it is kept, since a plan with small slips is better than none.', { problems: best.problems.slice(0, 8) }, 'level');
    return { level, link: designed.link || null, panels: best.panels, changes: best.changes, cost };
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    return { level: null, link: null, panels, changes: [], cost };
  }
}

// Director: draw the floor plan and staging for a prose-first chapter written without one. The
// chapter's text is kept; only its pictured pages get a stage (and may have their picture words
// set straight with the plan). Not for a chapter readers have voted on.
export async function stageNovelChapter({ chapter: n = null } = {}) {
  const story = loadStory(SID());
  if (!story?.novel?.bible) throw bad('This story is not written prose first.', 400);
  const chapter = loadChapter(SID(), Number(n) || story.current);
  if (!chapter?.script?.prose) throw bad('That chapter has no prose.', 400);
  if (chapter.n !== story.current) throw bad('Only the newest chapter can get a floor plan afterwards.', 409);
  const scene = sceneBefore(story, chapter);
  const staged = await stageNovel(story, chapter, chapter.script.prose, chapter.script.panels, scene);
  if (!staged.level) return { ok: false, cost: staged.cost };
  const fresh = loadChapter(SID(), chapter.n);
  const saved = { ...fresh, script: { ...fresh.script, panels: staged.panels, changes: staged.changes }, level: staged.level, levelLink: staged.link, sceneStart: scene || null };
  saveChapter(SID(), saved);
  if (published(saved)) { const latest = loadStory(SID()); saveStory({ ...latest, ...sceneAfter(latest, saved) }); }
  return { ok: true, cost: staged.cost, level: staged.level.name, staged: staged.panels.filter(panel => panel.stage).length };
}

// Director: archive the running story and found a novel-mode story from the same founding
// choices (or those given). draft: adopt the series bible of a finished draft instead of
// building a new one. Chapter 1 is written at once; after it, readers vote as usual.
export function startNovelStory({ draft = null, choices: given = null, audience = 'adult', model = null, note = '', random = false } = {}) {
  const old = loadStory(SID());
  let choices = Array.isArray(given) ? given.map(item => String(item).slice(0, 300)).filter(Boolean).slice(0, 16) : [];
  // random: a clean slate, one option drawn from every founding question (the genre included).
  let drawnGenre = null;
  if (!choices.length && random) {
    choices = QUESTIONS.filter(question => !['character', 'opening', 'style'].includes(question.id)).map(question => {
      const option = question.options[Math.floor(Math.random() * question.options.length)];
      if (question.id === 'genre') drawnGenre = option.genre || null;
      return `${question.title} (${question.prompt}) ${option.label}. ${option.detail}`;
    });
  }
  if (!choices.length && old?.genesis?.result) choices = chosenOf(old).filter(choice => choice.id !== 'style').map(choice => `${choice.title} (${choice.prompt}) ${choice.label}${choice.detail ? `. ${choice.detail}` : ''}`);
  let adopted = null;
  if (draft) {
    adopted = novelDraft(draft);
    if (!adopted.bible) throw bad('That draft has no series bible.', 400);
    choices = adopted.choices?.length ? adopted.choices : choices;
  }
  if (!choices.length) throw bad('No founding choices: give "choices", or run the founding vote first.', 400);
  const genre = adopted?.genre || (random ? (GENRES[drawnGenre] ? drawnGenre : null) : GENRES[old?.genre] ? old.genre : null);
  restartStory({ mode: 'seed' });
  const fresh = loadStory(SID());
  const novel = { choices, audience: audienceOf(audience), model: cleanModelId(model) || null, note: String(note || '').slice(0, 1000), bible: adopted?.bible || null, audit: adopted?.audit || null, memory: null, fromDraft: adopted?.id || null };
  saveStory({ ...fresh, ...(adopted ? novelCard(adopted.bible) : { title: 'A new story', tagline: 'Its world is being written.', cast: [], world: [], rules: [], objective: '', opening: '', look: '' }), genre, status: 'setup', totalChapters: null, novel });
  return { ok: true, fromDraft: adopted?.id || null };
}

// Director: the whole world map, also what is still under fog, with each chapter's pages.
export function atlasView() {
  const story = loadStory(SID());
  if (!story?.novel) return { atlas: null, chapters: [] };
  const chapters = [];
  for (let n = 1; n <= story.current; n += 1) { const chapter = loadChapter(SID(), n); if (chapter?.script) chapters.push({ n, title: chapter.script.title, state: chapter.state, pages: chapter.script.atlas?.pages || null }); }
  return { atlas: story.novel.atlas ? atlasArtView(story, SID(), story.novel.atlas) : null, chapters };
}

// Director: draw the map for chapters written before there was one (or again, with redraw),
// one cheap call a chapter in order, each starting from the map the chapter before left.
export async function drawNovelAtlas({ redraw = false, paint: painting = false } = {}) {
  const story = loadStory(SID());
  if (!story?.novel?.bible) throw bad('This story is not written prose first.', 400);
  let cost = 0; const drawn = [];
  for (let n = 1; n <= story.current; n += 1) {
    const chapter = loadChapter(SID(), n);
    if (!chapter?.script?.panels?.length || chapter.state === 'generating') continue;
    if (chapter.script.atlas && !redraw) continue;
    const mapped = await drawAtlas(story.novel.bible, atlasBefore(loadStory(SID()), n), chapter.script.panels, n);
    cost += mapped.cost;
    if (!mapped.atlas) { drawn.push({ n, ok: false }); break; }
    const fresh = loadChapter(SID(), n);
    saveChapter(SID(), { ...fresh, script: { ...fresh.script, atlas: mapped.atlas } });
    drawn.push({ n, ok: true, places: mapped.atlas.map.places.length, revealed: mapped.atlas.pages.reduce((sum, page) => sum + page.reveal.length, 0) });
  }
  let last = null;
  for (let n = 1; n <= story.current; n += 1) { const chapter = loadChapter(SID(), n); if (chapter?.script?.atlas?.map && published(chapter)) last = chapter.script.atlas.map; }
  if (last) { const latest = loadStory(SID()); saveStory({ ...latest, novel: { ...latest.novel, atlas: last } }); }
  if (painting && last) {
    if (painting === 'again') { const latest = loadStory(SID()); saveStory({ ...latest, novel: { ...latest.novel, atlasArt: null } }); }
    cost += await paintAtlasArt(last);
  }
  return { ok: true, drawn, cost, art: loadStory(SID()).novel?.atlasArt || null };
}

// Director: cut an open, unvoted novel chapter into panels again from its prose (the prose is
// kept). Used when the adaptation rules change. Returns at once; the chapter changes in place.
// Mends a prose chapter's title, and an opening paragraph the title swallowed (chapter 6 of The Cold
// Tin, 2026-12-15: written without a title line, its first paragraph became a cut-off title).
// opening: a paragraph put back at the start of the prose and of the first page. No title: the
// chapter is named by the narrator's model (one small call).
export async function retitleNovelChapter({ chapter: n = null, title = '', opening = '' } = {}) {
  const story = loadStory(SID());
  const chapter = loadChapter(SID(), Number(n) || story?.current);
  if (!chapter?.script?.novel) throw bad('That chapter is not a prose chapter.', 400);
  const first = text(opening, 3000);
  let script = chapter.script;
  if (first && !script.prose.startsWith(first.slice(0, 40))) {
    const panels = script.panels.map((panel, index) => (index === 0 && panel.caption ? { ...panel, caption: `${first}\n\n${panel.caption}` } : panel));
    const prose = `${first}\n\n${script.prose}`;
    script = { ...script, prose, panels, words: prose.split(/\s+/).filter(Boolean).length };
  }
  let named = text(title, 80), cost = 0;
  if (!named) { const got = await titleFor(script.prose, { n: chapter.n }); named = got.title; cost = got.cost; }
  if (!named) throw bad('No title came back; send one.', 502);
  const memory = script.memory ? { ...script.memory, chapters: (script.memory.chapters || []).map(item => (item.n === chapter.n ? { ...item, title: named } : item)) } : script.memory;
  saveChapter(SID(), { ...chapter, script: { ...script, title: named, memory } });
  const fresh = loadStory(SID());
  if (fresh?.novel?.memory?.chapters && fresh.current === chapter.n) saveStory({ ...fresh, novel: { ...fresh.novel, memory: { ...fresh.novel.memory, chapters: fresh.novel.memory.chapters.map(item => (item.n === chapter.n ? { ...item, title: named } : item)) } } });
  return { chapter: chapter.n, title: named, opened: script !== chapter.script, cost };
}

// Director: see or set the fixed looks of people who are not leads (story.extras). A look given
// here replaces the old one (unlike a chapter's, which only adds new names); an empty look
// removes the name. GET-like with no body.
// Director: put a story back from copies (the 2026-12-19 accident). `peek` lists what the
// folder holds; `chapter` writes one chapter file as given (a missing grid is found in img/ by
// its pictures' names); `story` writes story.json. Nothing is painted or written by a model.
export function restoreStory({ peek = false, chapter = null, story = null } = {}) {
  const dir = storyDir(SID());
  if (chapter && Number(chapter.n) > 0) {
    const fixed = { ...chapter, n: Math.floor(Number(chapter.n)) };
    if (!fixed.grid) {
      const first = (fixed.images || []).find(Boolean);
      const base = first?.file ? first.file.replace(/-p\d+\.[a-z]+$/, '') : null;
      let files = [];
      try { files = readdirSync(join(dir, 'img')); } catch {}
      const grid = base ? files.find(name => name.startsWith(`${base}.`)) : null;
      if (grid) fixed.grid = { file: grid, mediaType: MEDIA[grid.split('.').pop()] || 'image/png' };
    }
    saveChapter(SID(), fixed);
  }
  if (story && story.id === SID() && story.title) saveStory(story);
  const chapters = [];
  for (let n = 1; n <= 40; n += 1) { const one = loadChapter(SID(), n); if (one) chapters.push({ n, title: one.script?.title || null, state: one.state, novel: Boolean(one.script?.novel), images: (one.images || []).filter(Boolean).length, grid: one.grid?.file || null }); }
  const now = loadStory(SID());
  return { story: now ? { title: now.title, current: now.current, status: now.status } : null, chapters, peek: Boolean(peek) };
}

// Director: cut a character's portrait out of a painted page ({ name, chapter, panel (1-based),
// box: [x0, y0, x1, y1] fractions of that picture }), to be their reference from now on.
export function novelPortrait({ name: raw = '', chapter: n = null, panel = null, box = null } = {}) {
  const name = text(raw, 60);
  const chapter = loadChapter(SID(), Number(n));
  const image = chapter?.images?.[Number(panel) - 1];
  if (!name || !image) throw bad('Name a person, a chapter and one of its pictured pages.', 400);
  let bytes; try { bytes = readFileSync(join(storyDir(SID()), 'img', image.file)); } catch { throw bad('That picture file is missing.', 404); }
  const cut = cropBox(bytes, box, { pad: 0 });
  if (!cut) throw bad('The box must be [x0, y0, x1, y1] fractions of the picture.', 400);
  const file = `person-${slug(name).slice(0, 30)}-${randomBytes(3).toString('hex')}.jpg`;
  writeBytes(join(storyDir(SID()), 'img', file), cut.bytes);
  const story = loadStory(SID());
  const key = Object.keys(story.extras || {}).find(other => other.toLowerCase() === name.toLowerCase()) || name;
  saveStory({ ...story, portraits: { ...(story.portraits || {}), [key]: { file, mediaType: 'image/jpeg', n: chapter.n } }, drawn: { ...(story.drawn || {}), [key]: story.drawn?.[key] || chapter.n } });
  return { name: key, file, src: `/media/${SID()}/${file}`, w: cut.w, h: cut.h };
}

export function novelPeople({ people = null, drawn = null } = {}) {
  const story = loadStory(SID());
  if (!story) throw bad('No story.', 404);
  if (people && typeof people === 'object') {
    const extras = { ...(story.extras || {}) };
    for (const [raw, look] of Object.entries(people)) {
      const name = text(raw, 60); if (!name) continue;
      const same = Object.keys(extras).find(key => key.toLowerCase() === name.toLowerCase());
      if (same) delete extras[same];
      if (text(look, 300)) extras[name] = text(look, 300);
    }
    saveStory({ ...loadStory(SID()), extras: Object.fromEntries(Object.entries(extras).slice(-40)) });
  }
  if (drawn && typeof drawn === 'object') {
    // Which chapter first drew each person (their canon picture); 0 or null forgets it.
    const map = { ...(loadStory(SID()).drawn || {}) };
    for (const [raw, n] of Object.entries(drawn)) { const name = text(raw, 60); if (!name) continue; if (Number(n) > 0) map[name] = Math.floor(Number(n)); else delete map[name]; }
    saveStory({ ...loadStory(SID()), drawn: map });
  }
  const now = loadStory(SID());
  return { people: now.extras || {}, drawn: now.drawn || {}, portraits: Object.fromEntries(Object.entries(now.portraits || {}).map(([name, one]) => [name, { src: `/media/${SID()}/${one.file}`, n: one.n }])) };
}

export async function readaptNovelChapter({ chapter: n = null } = {}) {
  const story = loadStory(SID());
  if (!story?.novel?.bible) throw bad('This story is not written prose first.', 400);
  const chapter = loadChapter(SID(), Number(n) || story.current);
  if (!chapter?.script?.prose) throw bad('That chapter has no prose.', 400);
  if (chapter.state !== 'open' && chapter.state !== 'review') throw bad('Only an open chapter can be cut again.', 409);
  if (hasVotes(chapter)) throw bad('Readers have voted on this chapter.', 409);
  {
    {
      const adapted = await cutChecked(story.novel.bible, chapter.script.prose, { n: chapter.n, last: isLast(story, chapter.n) });
      const fresh = loadChapter(SID(), chapter.n);
      if (hasVotes(fresh)) throw bad('Readers voted while the chapter was being cut.', 409);
      const mapped = await drawAtlas(story.novel.bible, atlasBefore(story, chapter.n), adapted.panels, chapter.n);
      const again = loadChapter(SID(), chapter.n);
      if (hasVotes(again)) throw bad('Readers voted while the chapter was being cut.', 409);
      const script = { ...again.script, panels: adapted.panels, questions: adapted.questions, kind: adapted.kind || again.script.kind, state: adapted.state, facts: adapted.facts, consequences: adapted.consequences, extras: adapted.extras || [], ...(mapped.atlas ? { atlas: mapped.atlas } : {}) };
      saveChapter(SID(), { ...again, script, images: adapted.panels.map(() => null), visions: adapted.panels.map(() => null), readaptedAt: iso() });
      if (again.state === 'open' && adapted.extras?.length) { const latest = loadStory(SID()); saveStory({ ...latest, extras: keepPeople(latest.extras, adapted.extras) }); }
      if (mapped.atlas && again.state === 'open') { const latest = loadStory(SID()); saveStory({ ...latest, novel: { ...latest.novel, atlas: mapped.atlas.map } }); }
      return { ok: true, chapter: chapter.n, pages: adapted.panels.length, cost: adapted.cost + mapped.cost };
    }
  }
}

// Director: write the index entries of a published novel chapter that has none (or `again`), and
// mark them on its pictures with a look at the sheet that asks only for the marks, so the effects,
// faces and bubbles of the chapter stay as they are. One chapter a call (two cheap calls).
export async function novelIndex({ chapter: n = null, again = false } = {}) {
  const story = loadStory(SID());
  const chapter = loadChapter(SID(), Number(n) || story?.current);
  if (!chapter?.script?.novel) throw bad('That chapter is not a picture-book chapter.', 400);
  let cost = 0;
  let index = chapter.script.index;
  if (!Array.isArray(index) || again) {
    const made = await indexPages(story, chapter.script.panels, chapter.n);
    index = made.index; cost += made.cost;
    const fresh = loadChapter(SID(), chapter.n);
    saveChapter(SID(), { ...fresh, script: { ...fresh.script, index } });
  }
  let marks = null;
  if (index.length && chapter.grid) {
    const pictured = chapter.script.panels.map((panel, i) => (chapter.images?.[i] ? i : -1)).filter(i => i >= 0);
    const bytes = readFileSync(join(storyDir(SID()), 'img', chapter.grid.file));
    marks = await markSheet({ bytes, mediaType: chapter.grid.mediaType }, pictured, index);
    if (marks) {
      const fresh = loadChapter(SID(), chapter.n);
      saveChapter(SID(), { ...fresh, visions: fresh.script.panels.map((_, i) => ({ ...(fresh.visions?.[i] || { subjects: [], anatomy: [], skipped: true }), ...(pictured.includes(i) ? { marks: marks[pictured.indexOf(i)] || [] } : {}) })) });
    }
  }
  return { ok: true, chapter: chapter.n, index, marks, cost };
}
// Only the index marks, from one look at a chapter's sheet: [[{ term, box }] per picture] or null.
async function markSheet(art, pictured, entries) {
  try {
    const copy = makeCopy(art.bytes, 1600, 900);
    const image = copy ? { bytes: Buffer.from(copy.bytes), mediaType: 'image/jpeg', what: 'the sheet of four pictures' } : { bytes: art.bytes, mediaType: art.mediaType, what: 'the sheet of four pictures' };
    const reply = await chatJson({
      step: 'look', model: modelOf('vision').id, reasoning: 'low', temperature: 0, maxTokens: 2000, image, tag: { grid: true, marks: true },
      system: [
        'This sheet holds four illustrations in a 2 by 2 grid: top left, top right, bottom left, bottom right.',
        'ALL positions are fractions of the WHOLE SHEET (0,0 its top left corner, 1,1 its bottom right), so a picture in the top right has x above 0.5 and y below 0.5.',
        marksAsk(entries, pictured),
        'Reply with one JSON object only: { "pictures": [ { "marks": [] } ] } with four entries in reading order.',
      ].join('\n'),
      user: 'The sheet is attached.',
    });
    const list = Array.isArray(reply.value?.pictures) ? reply.value.pictures : [];
    const local = (k, x, y) => [Math.max(0, Math.min(1, (x - (k % 2) * 0.5) * 2)), Math.max(0, Math.min(1, (y - Math.floor(k / 2) * 0.5) * 2))];
    const marks = pictured.map((_, k) => cleanMarks((list[k]?.marks || []).map(mark => (Array.isArray(mark?.box) && mark.box.length === 4 && mark.box.every(Number.isFinite) ? { ...mark, box: [...local(k, mark.box[0], mark.box[1]), ...local(k, mark.box[2], mark.box[3])] } : mark)), entries));
    markCall(reply.span, { verdict: 'kept', why: `Index marks: ${marks.flat().map(mark => mark.term).join(', ') || 'none in the pictures'}.` });
    return marks;
  } catch (error) {
    return null;
  }
}

// Director: look at a novel chapter's picture sheet again for its moving effects (about $0.003),
// without painting. Used on chapters painted before the effects existed.
export async function novelEffects({ chapter: n = null } = {}) {
  const story = loadStory(SID());
  const chapter = loadChapter(SID(), Number(n) || story?.current);
  if (!chapter?.script?.novel || !chapter.grid) throw bad('That chapter has no picture sheet.', 400);
  const bytes = readFileSync(join(storyDir(SID()), 'img', chapter.grid.file));
  const pictured = chapter.script.panels.map((panel, index) => (chapter.images?.[index] ? index : -1)).filter(index => index >= 0);
  const seen = await lookSheet({ bytes, mediaType: chapter.grid.mediaType }, pictured.length, story.cast || []);
  if (!seen) throw bad('The look failed; try again.', 502);
  const fresh = loadChapter(SID(), chapter.n);
  saveChapter(SID(), { ...fresh, visions: fresh.script.panels.map((_, index) => ({ ...(fresh.visions?.[index] || { subjects: [], anatomy: [], skipped: true }), ...(seen[pictured.indexOf(index)] || {}) })) });
  return { ok: true, chapter: chapter.n, effects: seen };
}


// ---- popularity stats (server/stats.mjs reads the files) -----------------------------------------
// The running story and every archived one, each with the key that telemetry and favourites use.
export function statsFolders() {
  const current = loadStory(SID());
  const list = current ? [{ id: SID(), story: current, current: true }] : [];
  for (const old of listArchive()) { const story = loadStory(old.id); if (story) list.push({ id: old.id, story, current: false }); }
  return list.map(item => ({ ...item, key: storyKey(item.story) }));
}
// The hash the vote limit keeps per network, for joining logged addresses to old votes.
export const networkMark = (story, address) => addressMark(story, address);
