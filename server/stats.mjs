// Popularity at a glance for the desk (Lorentz, 2026-12-19: "how popular is it going", which
// chapters and stories do best, who is behind a suggestion). Two sources:
//  - the story files, complete from the start: votes (each with its time), comments, reads per
//    chapter (each reader dated by their latest read), favourites in Postgres;
//  - telemetry in Postgres (server/telemetry.mjs), from 0.89.0 on: page loads, reads, votes,
//    comments and suggestions per network address.
// Old votes only kept a hash per network; a logged address is hashed the same way to find them.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as db from './db.mjs';
import * as engine from './engine.mjs';
import { readJson, storyDir } from './store.mjs';

const DAY = 86_400_000;
const dayOf = value => { const time = typeof value === 'number' ? value : Date.parse(value); return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : null; };
const list = dir => { try { return readdirSync(dir); } catch { return []; } };

// Everything the files of one story say, chapter by chapter.
function scanStory({ id, story, key, current }) {
  const dir = storyDir(id);
  const chapters = new Map();
  const at = n => chapters.get(n) || chapters.set(n, { n, title: null, publishedAt: null, reads: 0, readers: 0, votes: 0, voters: new Set(), extra: 0, comments: 0, favourites: 0 }).get(n);
  for (let n = 1; n <= (story.current || 0); n += 1) {
    const chapter = readJson(join(dir, 'chapters', `${String(n).padStart(4, '0')}.json`));
    if (chapter) Object.assign(at(n), { title: chapter.script?.title || null, publishedAt: chapter.publishedAt || null });
  }
  const days = {};
  const bump = (day, field, by = 1) => { if (!day) return; (days[day] ||= { votes: 0, extra: 0, comments: 0, reads: 0 })[field] += by; };
  const pollOf = name => { const found = /^(\d+)(?:-q\d+)?$/.exec(name); return found ? Number(found[1]) : null; };
  let foundingVotes = 0;
  for (const poll of list(join(dir, 'votes'))) {
    const n = pollOf(poll);
    for (const file of list(join(dir, 'votes', poll)).filter(name => name.endsWith('.json'))) {
      const vote = readJson(join(dir, 'votes', poll, file));
      bump(dayOf(vote?.at), 'votes');
      if (n == null) { foundingVotes += 1; continue; }
      at(n).votes += 1; at(n).voters.add(file.slice(0, 32));
    }
  }
  for (const poll of list(join(dir, 'supervotes'))) {
    const n = pollOf(poll);
    for (const file of list(join(dir, 'supervotes', poll))) {
      const item = readJson(join(dir, 'supervotes', poll, file));
      if (!item?.votes) continue;
      bump(dayOf(item.at), 'extra', item.votes);
      if (n != null) at(n).extra += item.votes;
    }
  }
  for (const file of list(join(dir, 'comments')).filter(name => /^\d+\.json$/.test(name))) {
    const comments = readJson(join(dir, 'comments', file))?.comments || [];
    at(Number(file.slice(0, -5))).comments += comments.length;
    for (const item of comments) bump(dayOf(item.at), 'comments');
  }
  for (const [n, row] of Object.entries(readJson(join(dir, 'views.json')) || {})) {
    const readers = Object.values(row?.readers || {});
    Object.assign(at(Number(n)), { reads: row?.views || 0, readers: readers.length });
    for (const time of readers) bump(dayOf(time), 'reads');
  }
  // Which networks voted in this story: the hash kept per poll, with the readers behind it.
  const networks = new Map();
  for (const poll of list(join(dir, 'voters'))) {
    for (const file of list(join(dir, 'voters', poll)).filter(name => name.endsWith('.json'))) {
      const mark = file.slice(0, -5), readers = readJson(join(dir, 'voters', poll, file))?.readers || [];
      const row = networks.get(mark) || networks.set(mark, { polls: 0, votes: 0, readers: new Set() }).get(mark);
      row.polls += 1; row.votes += readers.length; readers.forEach(reader => row.readers.add(reader));
    }
  }
  return { id, key, story, current, chapters: [...chapters.values()].filter(row => row.n >= 1).sort((a, b) => a.n - b.n), days, foundingVotes, networks };
}

async function rows(text, params = []) {
  if (!db.configured()) return [];
  try { return await db.many(text, params); } catch { return []; }
}

export async function stats({ days: span = 30 } = {}) {
  const width = Math.min(365, Math.max(7, Number(span) || 30));
  const scanned = engine.statsFolders().map(scanStory);
  const favourites = await rows('select story, chapter as n, count(*)::int as count from user_favorites group by story, chapter');
  for (const row of favourites) {
    const chapter = scanned.find(item => item.key === row.story)?.chapters.find(item => item.n === row.n);
    if (chapter) chapter.favourites = row.count;
  }
  // Telemetry: per day, and per network address (people only: staff and bots are counted apart).
  const since = new Date(Date.now() - (width - 1) * DAY).toISOString().slice(0, 10);
  const hitDays = await rows(
    `select to_char(at at time zone 'UTC', 'YYYY-MM-DD') as day,
       count(*) filter (where kind = 'page')::int as pages,
       count(distinct address)::int as visitors
     from hits where at >= $1::date and not staff and not bot group by 1`, [since]);
  const first = (await rows('select min(at) as at, count(*)::int as n from hits'))[0] || {};
  const people = await rows(
    `select address, count(*)::int as requests,
       count(*) filter (where kind = 'page')::int as pages,
       count(distinct (story, chapter)) filter (where kind = 'read')::int as "chaptersRead",
       count(*) filter (where kind = 'vote')::int as votes,
       count(*) filter (where kind = 'comment')::int as comments,
       count(*) filter (where kind = 'suggestion')::int as suggestions,
       count(distinct reader)::int as readers, bool_or(bot) as bot, bool_or(staff) as staff,
       min(at) as "firstSeen", max(at) as "lastSeen", (array_agg(agent order by at desc))[1] as agent
     from hits where address is not null group by address order by max(at) desc limit 300`);
  // Every vote per network, old ones included, found through the vote limit's hash of the address.
  for (const person of people) {
    person.votesAllTime = 0;
    for (const item of scanned) {
      const row = item.networks.get(engine.networkMark(item.story, person.address));
      if (row) { person.votesAllTime += row.votes; row.known = person.address; }
    }
  }
  const unknown = scanned.flatMap(item => [...item.networks.entries()].filter(([, row]) => !row.known)
    .map(([mark, row]) => ({ story: item.story.title, network: mark.slice(0, 8), polls: row.polls, votes: row.votes, readers: row.readers.size })))
    .sort((a, b) => b.votes - a.votes).slice(0, 50);

  const dayList = Array.from({ length: width }, (_, index) => new Date(Date.parse(since) + index * DAY).toISOString().slice(0, 10));
  const series = dayList.map(day => {
    const files = scanned.reduce((sum, item) => { const row = item.days[day]; if (row) for (const field of Object.keys(sum)) sum[field] += row[field]; return sum; }, { votes: 0, extra: 0, comments: 0, reads: 0 });
    const hit = hitDays.find(row => row.day === day);
    return { day, ...files, pages: hit?.pages || 0, visitors: hit?.visitors || 0 };
  });
  const stories = scanned.map(item => ({
    id: item.id, key: item.key, title: item.story.title || item.id, current: item.current, startedAt: item.story.createdAt || null, archivedAt: item.story.archivedAt || null,
    foundingVotes: item.foundingVotes,
    chapters: item.chapters.map(({ voters, ...row }) => ({ ...row, voters: voters.size })),
    totals: {
      chapters: item.chapters.filter(row => row.title).length,
      reads: item.chapters.reduce((sum, row) => sum + row.reads, 0),
      readers: item.chapters.reduce((sum, row) => sum + row.readers, 0),
      votes: item.chapters.reduce((sum, row) => sum + row.votes, 0) + item.foundingVotes,
      comments: item.chapters.reduce((sum, row) => sum + row.comments, 0),
      favourites: item.chapters.reduce((sum, row) => sum + row.favourites, 0),
      networks: item.networks.size,
    },
  }));
  return { at: new Date().toISOString(), days: series, telemetry: { configured: db.configured(), since: first.at || null, rows: first.n || 0 }, stories, people, unknownNetworks: unknown };
}
