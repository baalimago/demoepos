// The desk's Overview and the telemetry behind it: page loads, reads, votes, comments and
// suggestions are logged with the network address; the suggestion box shows the sender's
// address; /api/admin/stats adds it all up per day, story, chapter and address, and links
// votes from before logging to an address through the vote limit's hash.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from '../server/vendor/bcryptjs.mjs';
import { startStub } from './stub-openrouter.mjs';
import { startDatabase } from './pg.mjs';

const database = await startDatabase();
const stub = await startStub({ creature: true });
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-stats-'));
const KEY = 'stats-test-key';
Object.assign(process.env, {
  DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60', VOTE_REQUESTS_PER_MINUTE: '500',
  AUTH_JSON: JSON.stringify({ users: [{ name: 'tester', hash: bcrypt.hashSync(KEY, 4), role: 'owner' }] }),
});
const { createServer } = await import('../server/server.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function call(path, body, cookie = '', headers = {}) {
  const response = await fetch(base + path, body === undefined ? { headers: { cookie, ...headers } }
    : { method: 'POST', headers: { 'content-type': 'application/json', cookie, ...headers }, body: JSON.stringify(body) });
  const setCookie = response.headers.getSetCookie().map(line => line.split(';')[0]).filter(pair => !pair.endsWith('=')).join('; ');
  return { status: response.status, body: await response.json().catch(() => null), cookie: setCookie };
}
async function until(check, label) {
  for (let i = 0; i < 300; i += 1) { const view = (await call('/api/story')).body; if (check(view)) return view; await fetch(`${base}/api/tick`, { method: 'POST' }); await sleep(25); }
  throw new Error(`timed out waiting for ${label}`);
}
const from = ip => ({ 'x-forwarded-for': ip, 'user-agent': 'Mozilla/5.0 (test browser)' });

try {
  const story = await until(view => view.ballot, 'chapter 1');
  const desk = (await call('/api/admin/login', { name: 'tester', key: KEY })).cookie;
  assert.ok(desk);

  // Reader A at 203.0.113.7 reads chapter 1, opens its page (the address with a ::ffff: prefix) and votes.
  const a = '';
  const page = await fetch(`${base}/chapter/1`, { headers: { ...from('::ffff:203.0.113.7'), cookie: a } });
  assert.equal(page.status, 200);
  const q = story.ballot.questions[0];
  const voted = await call('/api/vote', { chapter: 1, question: 0, option: 1, label: q.options[1].label }, a, from('203.0.113.7'));
  assert.equal(voted.status, 200);
  const cookieA = a || voted.cookie;
  await call('/api/view', { chapter: 1 }, cookieA, from('203.0.113.7'));
  // A crawler and the desk itself are logged apart from people.
  await fetch(`${base}/`, { headers: { 'x-forwarded-for': '198.51.100.9', 'user-agent': 'Googlebot/2.1' } });
  await fetch(`${base}/`, { headers: { 'x-forwarded-for': '192.0.2.50', 'user-agent': 'Mozilla/5.0', cookie: desk } });
  // Reader B sends a suggestion; its address is kept and shown on the desk.
  assert.equal((await call('/api/suggestion', { text: 'A story about Lego Transformers please', page: '/chapter/1' }, '', from('198.51.100.23'))).status, 200);
  await sleep(300); // telemetry is written after the answer

  const box = (await call('/api/admin/box', undefined, desk)).body;
  const note = box?.suggestions?.find(item => /Lego/.test(item.body));
  assert.ok(note, `suggestion listed: ${JSON.stringify(box)?.slice(0, 200)}`);
  assert.equal(note.address, '198.51.100.23');

  // Only the desk may see the stats.
  assert.equal((await call('/api/admin/stats')).status, 401);
  const stats = (await call('/api/admin/stats?days=14', undefined, desk)).body;
  assert.equal(stats.days.length, 14);
  const today = stats.days.at(-1);
  assert.equal(today.votes, 1);
  assert.ok(today.reads >= 1, 'a read today');
  assert.equal(today.visitors, 2, 'reader A and the suggestion sender; not the bot, not the desk');
  assert.equal(stats.stories.length, 1);
  const running = stats.stories[0];
  assert.equal(running.current, true);
  assert.equal(running.chapters.find(row => row.n === 1).voters, 1);
  assert.equal(running.chapters.find(row => row.n === 1).readers, 1);
  assert.equal(running.totals.networks, 1);
  const board = async query => (await call(`/api/admin/visitors?${query}`, undefined, desk)).body;
  assert.equal((await call('/api/admin/visitors')).status, 401);
  let list = await board('who=all');
  const person = list.rows.find(row => row.address === '203.0.113.7');
  assert.ok(person, 'reader A by address, ::ffff: prefix dropped');
  assert.deepEqual({ votes: person.votes, votesAllTime: person.votesAllTime, chaptersRead: person.chaptersRead, pages: person.pages, bot: person.bot, staff: person.staff },
    { votes: 1, votesAllTime: 1, chaptersRead: 1, pages: 1, bot: false, staff: false });
  assert.equal(list.rows.find(row => row.address === '198.51.100.23').suggestions, 1);
  assert.equal(list.rows.find(row => row.address === '198.51.100.9').bot, true);
  assert.equal(list.rows.find(row => row.address === '192.0.2.50').staff, true);
  assert.deepEqual((await board('who=people')).rows.map(row => row.address).sort(), ['198.51.100.23', '203.0.113.7']);
  assert.deepEqual((await board('who=bots')).rows.map(row => row.address), ['198.51.100.9']);
  // An account signed in from an address shows on its row and can be searched for.
  const reg = await call('/api/account/register', { name: 'Paulina', email: 'paulina@example.com', password: 'a-long-password' }, '', from('203.0.113.80'));
  assert.equal(reg.status, 200);
  await fetch(`${base}/chapter/1`, { headers: { ...from('203.0.113.80'), cookie: reg.cookie } });
  await call('/api/view', { chapter: 1 }, reg.cookie, from('203.0.113.80'));
  await call('/api/view', { chapter: 1 }, reg.cookie, from('203.0.113.80'));
  await sleep(300);
  list = await board('who=accounts');
  assert.deepEqual(list.rows.map(row => row.address).sort(), ['192.0.2.50', '203.0.113.80']); // the desk's own sign-in counts too
  const paulina = list.rows.find(row => row.address === '203.0.113.80');
  assert.deepEqual({ address: paulina.address, accounts: paulina.accounts, names: paulina.accountList.map(item => item.name), chapters: paulina.chaptersRead, reads: paulina.reads, signups: paulina.signups },
    { address: '203.0.113.80', accounts: 1, names: ['Paulina'], chapters: 1, reads: 2, signups: 1 });
  assert.equal((await board('who=all&find=paul')).rows[0].address, '203.0.113.80');
  assert.equal((await board('who=all&find=203.0.113.8')).total, 1);
  // Ranked by a column, paged, at most 100 a page, unknown sorts fall back to requests.
  for (let i = 0; i < 12; i += 1) await fetch(`${base}/`, { headers: from(`192.0.2.${100 + i}`) });
  await sleep(400);
  list = await board('who=people&sort=pages&size=10');
  assert.deepEqual({ size: list.size, rows: list.rows.length, pages: list.pages, total: list.total, sort: list.sort }, { size: 10, rows: 10, pages: 2, total: 15, sort: 'pages' });
  assert.ok(list.rows.every((row, i) => !i || list.rows[i - 1].pages >= row.pages));
  assert.equal((await board('who=people&sort=pages&size=10&page=2')).rows.length, 5);
  assert.equal((await board('who=people&page=99&size=10')).page, 2);
  assert.equal((await board('size=5000')).size, 100);
  assert.equal((await board('')).size, 15); // the top 15 unless asked for more
  // An address of a cloud provider is a machine, not a person, whatever its user agent says.
  await fetch(`${base}/`, { headers: from('20.114.254.94') });
  await sleep(300);
  assert.ok(!(await board('who=people&size=100')).rows.some(row => row.address === '20.114.254.94'));
  const machine = (await board('who=bots')).rows.find(row => row.address === '20.114.254.94');
  assert.deepEqual({ cloud: machine?.cloud, bot: machine?.bot }, { cloud: 'Azure', bot: false });
  // Rows from before the provider was looked up get it once the server starts.
  const db = await import('../server/db.mjs');
  await db.query("update visitors set cloud = null where address in ('20.114.254.94', '203.0.113.7')");
  const { fillClouds } = await import('../server/telemetry.mjs');
  assert.equal(await fillClouds(), 2);
  assert.deepEqual((await db.many("select address, cloud from visitors where address in ('20.114.254.94', '203.0.113.7') order by 1")).map(row => row.cloud), ['Azure', '']);
  const { cloudOf } = await import('../server/cloud.mjs');
  assert.deepEqual(['2600:1900:0:3e05::1e', '::ffff:3.5.1.1', '2a01:4f8:1:2::3', '86.50.1.2', 'nonsense'].map(cloudOf), ['Google', 'AWS', 'Hetzner', null, null]);
  assert.equal((await board('sort=address;drop table users')).sort, 'requests');
  assert.ok(stats.telemetry.since && stats.telemetry.rows >= 6);
  console.log('ok: stats');
} finally {
  server.close(); stub.close();
  const { close } = await import('../server/db.mjs'); await close();
  await database.stop();
  rmSync(dataDir, { recursive: true, force: true });
}
