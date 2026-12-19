// One row per thing a visitor does (server/stats.mjs adds them up for the desk). Written after
// the answer, never in its way: a failed insert is dropped. Nothing is kept without Postgres.
import * as db from './db.mjs';
import * as iam from './iam/iam.mjs';
import { currentStoryKey } from './engine.mjs';
import { cloudOf } from './cloud.mjs';

const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|whatsapp|telegram|discord|curl|wget|python|go-http|node-fetch|axios|headless|lighthouse|monitor|uptime|scan/i;
export const cleanAddress = address => String(address || '').trim().toLowerCase().replace(/^::ffff:(?=\d+\.)/, '').slice(0, 64) || null;
const cut = (value, size) => (value == null ? null : String(value).slice(0, size));

// Each hit is one row in `hits` and, in one transaction, a bump of its address's totals in
// `visitors`: the counters, a chapter it had not read before, an account not seen from it before.
export function record(kind, req, { address, reader = null, chapter = null, path = null, story, user: known = null } = {}) {
  if (!db.configured()) return;
  const agent = cut(req?.headers?.['user-agent'] || '', 200);
  const where = cleanAddress(address);
  Promise.resolve().then(async () => {
    const user = known || await iam.sessionOf(req).catch(() => null);
    const staff = Boolean(user && iam.can(user, 'desk.view'));
    const key = story !== undefined ? story : (() => { try { return currentStoryKey(); } catch { return null; } })();
    const n = Number.isInteger(chapter) ? chapter : null;
    const bot = BOT.test(agent || '') || !agent;
    await db.query('insert into hits (kind, address, reader, story, chapter, path, agent, bot, staff, user_id) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
      [kind, where, cut(reader, 64), cut(key, 40), n, cut(path, 120), agent, bot, staff, user?.uid || null]);
    if (!where) return;
    await db.tx(async t => {
      await t.query(`
        insert into visitors as v (address, requests, pages, reads, votes, comments, suggestions, signups, bot, staff, agent, last_user_id, cloud)
        values ($1, 1, ($2 = 'page')::int, ($2 = 'read')::int, ($2 = 'vote')::int, ($2 = 'comment')::int, ($2 = 'suggestion')::int, ($2 = 'signup')::int, $3, $4, $5, $6, $7)
        on conflict (address) do update set requests = v.requests + 1, pages = v.pages + excluded.pages, reads = v.reads + excluded.reads,
          votes = v.votes + excluded.votes, comments = v.comments + excluded.comments, suggestions = v.suggestions + excluded.suggestions,
          signups = v.signups + excluded.signups, bot = v.bot or excluded.bot, staff = v.staff or excluded.staff,
          agent = coalesce(excluded.agent, v.agent), last_user_id = coalesce(excluded.last_user_id, v.last_user_id), cloud = excluded.cloud, last_seen = now()`,
        [where, kind, bot, staff, agent || null, user?.uid || null, cloudOf(where) || '']);
      if (kind === 'read' && key && n != null && (await t.query('insert into visitor_chapters (address, story, chapter) values ($1, $2, $3) on conflict do nothing', [where, cut(key, 40), n])).rowCount) {
        await t.query('update visitors set chapters_read = chapters_read + 1 where address = $1', [where]);
      }
      if (user?.uid) {
        const seen = await t.one(`insert into visitor_accounts as a (address, user_id) values ($1, $2) on conflict (address, user_id) do update set last_seen = now() returning (xmax = 0) as fresh`, [where, user.uid]);
        if (seen?.fresh) await t.query('update visitors set accounts = accounts + 1 where address = $1', [where]);
      }
    });
  }).catch(error => { if (process.env.TELEMETRY_DEBUG) console.error('telemetry', error.message); });
}

// Addresses logged before 0.92.0 have no provider yet: look them up once, a batch at a time.
export async function fillClouds() {
  if (!db.configured()) return 0;
  let done = 0;
  for (;;) {
    const batch = await db.many('select address from visitors where cloud is null limit 500');
    if (!batch.length) return done;
    await db.query('update visitors v set cloud = x.cloud from unnest($1::text[], $2::text[]) as x(address, cloud) where v.address = x.address',
      [batch.map(row => row.address), batch.map(row => cloudOf(row.address) || '')]);
    done += batch.length;
  }
}
