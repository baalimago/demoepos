// Popularity at a glance for the desk (Lorentz, 2026-12-19: "how popular is it going", which
// chapters and stories do best, who is behind a suggestion). Two sources:
//  - the story files, complete from the start: votes (each with its time), comments, reads per
//    chapter (each reader dated by their latest read), favourites in Postgres;
//  - telemetry in Postgres (server/telemetry.mjs), from 0.89.0 on: `hits` (one row per page load,
//    read, vote, comment, suggestion) for the per-day charts, and `visitors` (running totals per
//    network address, 0.91.0) for the paginated leaderboard.
// Old votes only kept a hash per network; a listed address is hashed the same way to find them.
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
     from hits where at >= $1::date and not staff and not bot
       and not exists (select 1 from visitors v where v.address = hits.address and v.cloud <> '') group by 1`, [since]);
  const first = (await rows('select min(at) as at, count(*)::int as n from hits'))[0] || {};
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
  return { at: new Date().toISOString(), days: series, telemetry: { configured: db.configured(), since: first.at || null, rows: first.n || 0 }, stories };
}

// The leaderboard by network address: one page of `visitors`, sorted and filtered on the server.
// Sorting uses the indexes of migration 007; the page is at most 100 rows, and only those rows
// get their accounts and their votes from before logging (hashing an address per story).
const SORTS = { requests: 'requests', pages: 'pages', chapters: 'chapters_read', reads: 'reads', votes: 'votes', comments: 'comments', suggestions: 'suggestions', accounts: 'accounts', last: 'last_seen', first: 'first_seen' };
// People: not a bot by its user agent, not from a cloud or hosting provider, not the desk.
const WHO = { people: "not bot and not staff and coalesce(cloud, '') = ''", accounts: 'accounts > 0', bots: "(bot or coalesce(cloud, '') <> '') and not staff", desk: 'staff', all: 'true' };
export async function visitorsPage({ sort = 'requests', who = 'people', find = '', page = 1, size = 15 } = {}) {
  if (!db.configured()) return { rows: [], total: 0, page: 1, pages: 0, size: 0, sort, who };
  const column = SORTS[sort] ? SORTS[sort] : 'requests';
  const filter = WHO[who] ? WHO[who] : WHO.people;
  const per = Math.min(100, Math.max(10, Number(size) || 15));
  const text = String(find || '').trim().toLowerCase().slice(0, 64);
  const params = [text];
  // An address that starts with the text, or an account used from it whose name or username has it.
  const search = text ? `and (address like $1 || '%' or exists (select 1 from visitor_accounts va join users u on u.id = va.user_id where va.address = visitors.address
      and (u.username like '%' || $1 || '%' or lower(u.display_name) like '%' || $1 || '%')))` : `and $1 = ''`;
  const total = (await db.one(`select count(*)::int as n from visitors where ${filter} ${search}`, params)).n;
  const pages = Math.max(1, Math.ceil(total / per));
  const at = Math.min(pages, Math.max(1, Math.floor(Number(page) || 1)));
  const found = await db.many(
    `select address, requests, pages, reads, chapters_read as "chaptersRead", votes, comments, suggestions, signups, accounts, bot, staff, agent, nullif(cloud, '') as cloud,
       first_seen as "firstSeen", last_seen as "lastSeen",
       coalesce((select json_agg(json_build_object('id', u.id, 'name', u.display_name, 'username', u.username) order by va.last_seen desc)
         from (select * from visitor_accounts where address = visitors.address order by last_seen desc limit 3) va join users u on u.id = va.user_id), '[]') as "accountList"
     from visitors where ${filter} ${search}
     order by ${column} desc, address limit ${per} offset ${(at - 1) * per}`, params);
  const folders = engine.statsFolders().map(folder => ({ folder, dir: storyDir(folder.id) }));
  for (const row of found) {
    row.votesAllTime = 0;
    for (const { folder, dir } of folders) {
      const mark = engine.networkMark(folder.story, row.address);
      for (const poll of list(join(dir, 'voters'))) row.votesAllTime += readJson(join(dir, 'voters', poll, `${mark}.json`))?.readers?.length || 0;
    }
  }
  return { rows: found, total, page: at, pages, size: per, sort: Object.keys(SORTS).find(key => SORTS[key] === column), who: WHO[who] ? who : 'people', find: text };
}
