// One row per thing a visitor does (server/stats.mjs adds them up for the desk). Written after
// the answer, never in its way: a failed insert is dropped. Nothing is kept without Postgres.
import * as db from './db.mjs';
import * as iam from './iam/iam.mjs';
import { currentStoryKey } from './engine.mjs';

const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|whatsapp|telegram|discord|curl|wget|python|go-http|node-fetch|axios|headless|lighthouse|monitor|uptime|scan/i;
export const cleanAddress = address => String(address || '').trim().toLowerCase().replace(/^::ffff:(?=\d+\.)/, '').slice(0, 64) || null;
const cut = (value, size) => (value == null ? null : String(value).slice(0, size));

export function record(kind, req, { address, reader = null, chapter = null, path = null, story } = {}) {
  if (!db.configured()) return;
  const agent = cut(req?.headers?.['user-agent'] || '', 200);
  Promise.resolve().then(async () => {
    const staff = await iam.sessionOf(req).then(user => Boolean(user && iam.can(user, 'desk.view'))).catch(() => false);
    const key = story !== undefined ? story : (() => { try { return currentStoryKey(); } catch { return null; } })();
    await db.query('insert into hits (kind, address, reader, story, chapter, path, agent, bot, staff) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [kind, cleanAddress(address), cut(reader, 64), cut(key, 40), Number.isInteger(chapter) ? chapter : null, cut(path, 120), agent, BOT.test(agent || '') || !agent, staff]);
  }).catch(() => {});
}
