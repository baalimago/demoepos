// The suggestion box. Anyone may write, signed in or not, so abuse is limited per network
// address: a few an hour and a couple of dozen a day (counted in Postgres, so the limit holds
// across instances), no repeats of the same text, and a hidden field that only bots fill in.
import * as db from './db.mjs';
import { mark, throttle } from './iam/iam.mjs';

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const PER_HOUR = Math.max(1, Number(process.env.SUGGESTIONS_PER_HOUR || 5));
const PER_DAY = Math.max(PER_HOUR, Number(process.env.SUGGESTIONS_PER_DAY || 20));

export async function submit({ text, page, website }, { address, raw = null, user = null } = {}) {
  // Bots fill every field; people never see this one. Answer as if it worked.
  if (website) return { ok: true };
  const body = String(text ?? '').replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (body.length < 5) throw fail('Write a few words first.');
  if (body.length > 1000) throw fail('Keep it under 1000 characters.');
  const where = await mark(address);
  await throttle(`suggest:hour:${where}`, PER_HOUR, 3600, 'That is a lot of suggestions. Try again in an hour.');
  await throttle(`suggest:day:${where}`, PER_DAY, 86_400, 'That is a lot of suggestions for one day. Try again tomorrow.');
  if (await db.one(`select 1 from suggestions where address_mark = $1 and body = $2 and created_at > now() - interval '1 day'`, [where, body])) return { ok: true };
  const path = typeof page === 'string' && /^\/[\w\-/.]{0,119}$/.test(page) ? page : null;
  await db.query('insert into suggestions (body, page, user_id, address_mark, address) values ($1, $2, $3, $4, $5)', [body, path, user?.uid || null, where, raw]);
  return { ok: true };
}

// For the desk. `address` is the sender's network address (kept since 0.89.0); `fromSameAddress`
// counts what else came from the same place, older notes included (they kept only the hash).
export async function list({ status = null, limit = 100 } = {}) {
  const rows = await db.many(
    `select s.id::int as id, s.body, s.page, s.status, s.created_at as "at", s.address, u.id as user, u.display_name as name,
       (select count(*)::int from suggestions o where o.address_mark = s.address_mark) as "fromSameAddress"
     from suggestions s left join users u on u.id = s.user_id
     where ($1::text is null or s.status = $1) order by s.created_at desc limit $2`,
    [['new', 'read', 'done'].includes(status) ? status : null, Math.min(500, Math.max(1, Number(limit) || 100))]);
  const counts = await db.one(`select count(*)::int as total, count(*) filter (where status = 'new')::int as new from suggestions`);
  return { suggestions: rows, counts };
}
export const waiting = async () => (await db.one(`select count(*)::int as n from suggestions where status = 'new'`)).n;

export async function setStatus(id, status) {
  if (!['new', 'read', 'done'].includes(status)) throw fail('The status is "new", "read" or "done".');
  if (!await db.one('update suggestions set status = $2 where id = $1 returning id', [Number(id) || 0, status])) throw fail('Unknown suggestion.', 404);
}
// Removes one, or everything that came from the same address as it (a flood).
export async function remove(id, { sameAddress = false } = {}) {
  const row = await db.one('select id, address_mark from suggestions where id = $1', [Number(id) || 0]);
  if (!row) throw fail('Unknown suggestion.', 404);
  const gone = sameAddress && row.address_mark
    ? await db.query('delete from suggestions where address_mark = $1', [row.address_mark])
    : await db.query('delete from suggestions where id = $1', [row.id]);
  return gone.rowCount;
}
