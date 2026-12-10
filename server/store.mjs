// The story as JSON files on the volume (users, roles and sessions are in Postgres: db.mjs, iam/).
// The architecture's Postgres schema (db/schema.sql) replaces this after the proof of concept; the shapes here follow it loosely (story, turn, ballot, vote).
// Each vote is its own file, so two instances can never overwrite each other's votes.
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { config } from './config.mjs';

export const storyDir = id => join(config.dataDir, 'stories', id);

export function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

// Write to a temp file and rename, so a reader never sees half a file.
export function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 1));
  renameSync(tmp, file);
}

export function writeBytes(file, bytes) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, file);
}

export const loadStory = id => readJson(join(storyDir(id), 'story.json'));
export const saveStory = story => writeJson(join(storyDir(story.id), 'story.json'), story);

const chapterFile = (id, n) => join(storyDir(id), 'chapters', `${String(n).padStart(4, '0')}.json`);
export const loadChapter = (id, n) => readJson(chapterFile(id, n));
export const saveChapter = (id, chapter) => writeJson(chapterFile(id, chapter.n), chapter);

const votesDir = (id, n) => join(storyDir(id), 'votes', String(n));
const READER = /^[0-9a-f]{32}$/;

export function castVote(id, n, reader, option) {
  if (!READER.test(reader)) throw new Error('bad reader id');
  writeJson(join(votesDir(id, n), `${reader}.json`), { option, at: new Date().toISOString() });
}

export function readVote(id, n, reader) {
  if (!READER.test(String(reader))) return null;
  const vote = readJson(join(votesDir(id, n), `${reader}.json`));
  return vote ? vote.option : null;
}

// Which readers have voted from one network address in one poll. The address is never stored:
// `mark` is a salted hash of it. Returns false when this reader would be one too many.
export function admitVoter(id, n, mark, reader, limit) {
  if (!/^[0-9a-f]{16,64}$/.test(mark)) throw new Error('bad address mark');
  const file = join(storyDir(id), 'voters', String(n), `${mark}.json`);
  const seen = readJson(file)?.readers || [];
  if (seen.includes(reader)) return true;
  if (seen.length >= limit) return false;
  writeJson(file, { readers: [...seen, reader] });
  return true;
}

// The readers (voting ids) whose free vote in one poll went to `option`.
export function votersFor(id, n, option) {
  let files = [];
  try { files = readdirSync(votesDir(id, n)).filter(name => /^[0-9a-f]{32}\.json$/.test(name)); } catch {}
  return files.filter(name => readJson(join(votesDir(id, n), name))?.option === option).map(name => name.slice(0, 32));
}

// Throws away every vote of one poll (the director rewrote the chapter it belonged to).
export function clearVotes(id, n) { try { rmSync(votesDir(id, n), { recursive: true, force: true }); } catch {} }

// Super votes: votes a signed-in reader bought (server/support.mjs). One file per payment, beside
// the free votes, so a payment counted twice is still one file. Nothing says who bought it.
const superDir = (id, n) => join(storyDir(id), 'supervotes', String(n));
const PAYMENT = /^[0-9a-f-]{36}$/;
export function castSuperVote(id, n, payment, option, votes) {
  if (!PAYMENT.test(payment)) throw new Error('bad payment id');
  writeJson(join(superDir(id, n), `${payment}.json`), { option, votes, at: new Date().toISOString() });
}
export function removeSuperVote(id, n, payment) {
  if (!PAYMENT.test(String(payment))) return;
  try { rmSync(join(superDir(id, n), `${payment}.json`), { force: true }); } catch {}
}
// Per option: how many votes super votes added, and how many super votes that was.
export function superTally(id, n, size) {
  const votes = Array(size).fill(0), count = Array(size).fill(0);
  let files = [];
  try { files = readdirSync(superDir(id, n)).filter(name => name.endsWith('.json')); } catch {}
  for (const name of files) {
    const item = readJson(join(superDir(id, n), name));
    if (item && Number.isInteger(item.option) && item.option >= 0 && item.option < size && Number.isInteger(item.votes) && item.votes > 0) { votes[item.option] += item.votes; count[item.option] += 1; }
  }
  return { votes, count };
}

// Votes per option index, for a ballot with `size` options: the free votes plus the super votes.
export function tally(id, n, size) {
  const counts = Array(size).fill(0);
  let files = [];
  try { files = readdirSync(votesDir(id, n)).filter(name => name.endsWith('.json')); } catch {}
  for (const name of files) {
    const vote = readJson(join(votesDir(id, n), name));
    if (vote && Number.isInteger(vote.option) && vote.option >= 0 && vote.option < size) counts[vote.option] += 1;
  }
  superTally(id, n, size).votes.forEach((extra, index) => { counts[index] += extra; });
  return counts;
}

// An exclusive claim: creating the file fails if it exists, so of two instances racing for
// the same key exactly one wins. Used to take the story's lease.
export function claim(file) {
  mkdirSync(dirname(file), { recursive: true });
  try { closeSync(openSync(file, 'wx')); return true; } catch { return false; }
}

// The cost ledger: one line per OpenRouter call, appended and never rewritten. It sits beside
// the stories, not inside one, so restarting a story does not reset the month's spend.
const ledgerFile = () => join(config.dataDir, 'costs.ndjson');
export function appendCost(entry) {
  mkdirSync(config.dataDir, { recursive: true });
  appendFileSync(ledgerFile(), JSON.stringify(entry) + '\n');
}
// Notes beside the ledger: what became of a painted picture (kept, discarded and why). They
// cost nothing and are kept apart, so the ledger stays one line per paid call.
const notesFile = () => join(config.dataDir, 'cost-notes.ndjson');
export function appendCostNote(entry) {
  try { mkdirSync(config.dataDir, { recursive: true }); appendFileSync(notesFile(), JSON.stringify(entry) + '\n'); } catch {}
}
export function readCostNotes() {
  const notes = [];
  let raw = '';
  try { raw = readFileSync(notesFile(), 'utf8'); } catch {}
  for (const line of raw.split('\n')) { if (line) { try { notes.push(JSON.parse(line)); } catch {} } }
  return notes;
}
export function readCosts(id) {
  let raw = '';
  // The first live story kept its ledger inside the story folder; read that too while it exists.
  for (const file of [join(storyDir(id), 'costs.ndjson'), ledgerFile()]) { try { raw += readFileSync(file, 'utf8') + '\n'; } catch {} }
  const entries = [];
  for (const line of raw.split('\n')) { if (line) { try { entries.push(JSON.parse(line)); } catch {} } }
  return entries;
}
