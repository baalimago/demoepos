// Support: readers who want to keep the stories running can buy a supporter pass. Reading and
// voting never depend on it, and nothing here changes a poll.
//
// The money goes through Stripe Checkout (their hosted page), so no card data touches this
// server. A row is written to `payments` before the buyer leaves for Stripe and settled when
// Stripe says the session is paid: by the webhook (POST /api/stripe/webhook, signed), or when the
// buyer comes back to /support, whichever is first. Both are safe to run twice.
//
// Nothing is offered until STRIPE_SECRET_KEY is set. No Stripe library: the deploy ships no
// node_modules, and two form-encoded calls do not need one.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.mjs';
import * as db from './db.mjs';
import { mark, throttle } from './iam/iam.mjs';

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const testMode = () => /^(sk|rk)_test_/.test(config.stripeKey);
export const enabled = () => Boolean(config.stripeKey) && db.configured() && config.supportAmounts.length > 0;

// The last thing that went wrong with Stripe, for /api/status: there is no log access on the edge.
let lastError = null;
const remember = (where, error) => { lastError = { at: new Date().toISOString(), where, error: String(error?.detail || error?.message || error).slice(0, 300) }; };
export const supportStatus = () => ({ keyConfigured: Boolean(config.stripeKey), testMode: testMode(), webhookSecret: Boolean(config.stripeWebhookSecret), offered: enabled(), amounts: config.supportAmounts, currency: config.supportCurrency, lastError });

async function stripe(path, params = null, { idempotencyKey = null } = {}) {
  let response, body = null;
  try {
    response = await fetch(config.stripeBase + path, {
      method: params ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${config.stripeKey}`,
        ...(params ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      },
      body: params ? new URLSearchParams(params).toString() : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    body = await response.json().catch(() => null);
  } catch (error) {
    remember(path, error);
    throw fail('The payment page could not be reached. Nothing was charged; try again in a moment.', 502);
  }
  if (!response.ok || !body) {
    remember(path, body?.error?.message || `HTTP ${response.status}`);
    throw fail('The payment service refused the request. Nothing was charged.', 502);
  }
  return body;
}

// A name for the supporters list: what the buyer typed, tidied. Shown as text, never as HTML.
const cleanName = raw => String(raw ?? '').replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);

// Start a purchase. -> { url } of Stripe's page. The pass needs no account; a signed-in buyer's
// account is remembered so their page can say thank you.
export async function checkout({ amount, name, listed }, { user = null, origin, address = 'unknown', story = null } = {}) {
  if (!enabled()) throw fail('Supporter passes are not switched on yet.', 503);
  const whole = Number(amount);
  if (!config.supportAmounts.includes(whole)) throw fail(`Pick one of the amounts on the page (${config.supportAmounts.join(', ')}).`);
  const shown = listed === true ? cleanName(name) || null : null;
  if (listed === true && !shown) throw fail('Write the name to show, or leave the list unticked.');
  await throttle(`support:hour:${await mark(address)}`, 10, 3600, 'That is a lot of tries. Come back in an hour.');
  const cents = whole * 100;
  const row = await db.one(
    `insert into payments (kind, amount_cents, currency, user_id, public_name, story, livemode) values ('supporter', $1, $2, $3, $4, $5, $6) returning id`,
    [cents, config.supportCurrency, user?.uid || null, shown, story, !testMode()]);
  const params = {
    mode: 'payment',
    success_url: `${origin}/support?thanks={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/support`,
    client_reference_id: row.id,
    'metadata[app]': 'demoepos', 'metadata[payment]': row.id,
    'payment_intent_data[metadata][app]': 'demoepos', 'payment_intent_data[metadata][payment]': row.id,
    'payment_intent_data[description]': 'Demoepos supporter pass',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': config.supportCurrency,
    'line_items[0][price_data][unit_amount]': String(cents),
    'line_items[0][price_data][tax_behavior]': 'inclusive',
    'line_items[0][price_data][product_data][name]': 'Demoepos supporter pass',
    'line_items[0][price_data][product_data][description]': 'Helps pay for writing and painting the chapters. Starts at once. Reading and voting stay free for everyone.',
    'custom_text[submit][message]': 'The pass starts as soon as you pay, so you ask for it to begin at once. Thank you for keeping the story going.',
    ...(config.stripeAutomaticTax ? { 'automatic_tax[enabled]': 'true' } : {}),
  };
  let session;
  try { session = await stripe('/v1/checkout/sessions', params, { idempotencyKey: `demoepos-${row.id}` }); }
  catch (error) { await db.query(`update payments set status = 'expired' where id = $1`, [row.id]).catch(() => {}); throw error; }
  if (!session.url || !/^cs_/.test(String(session.id))) { remember('checkout', 'no session url in the answer'); throw fail('The payment service answered oddly. Nothing was charged.', 502); }
  await db.query('update payments set stripe_session = $2, livemode = $3 where id = $1', [row.id, session.id, session.livemode === true]);
  return { url: session.url };
}

// A Checkout session as Stripe describes it -> our row. Only a paid session settles, and only once.
async function settle(session) {
  if (session?.payment_status !== 'paid') return null;
  const country = /^[A-Z]{2}$/.test(session.customer_details?.address?.country || '') ? session.customer_details.address.country : null;
  const intent = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id || null;
  return db.one(
    `update payments set status = 'paid', paid_at = now(), stripe_payment_intent = $2, country = $3, livemode = $4
     where stripe_session = $1 and status in ('open', 'expired') returning id`,
    [session.id, intent, country, session.livemode === true]);
}

// The buyer is back from Stripe with the session id in the address. Ask Stripe what became of it.
export async function confirm(sessionId) {
  const id = String(sessionId || '');
  if (!/^cs_(test|live)_[A-Za-z0-9]{8,200}$/.test(id)) throw fail('Unknown payment.', 404);
  const row = await db.one('select status, public_name as name, amount_cents as cents, currency from payments where stripe_session = $1', [id]);
  if (!row) throw fail('Unknown payment.', 404);
  if (row.status === 'open' && config.stripeKey) {
    const session = await stripe(`/v1/checkout/sessions/${id}`);
    if (await settle(session)) row.status = 'paid';
  }
  return { status: row.status, name: row.name, amount: row.cents / 100, currency: row.currency };
}

// Stripe's signature: "t=<seconds>,v1=<hex>[,v1=<hex>]" over "<t>.<raw body>", HMAC-SHA256 with
// the endpoint's signing secret. Old messages are refused so a captured one cannot be replayed.
export function verifySignature(raw, header, secret = config.stripeWebhookSecret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!secret) return false;
  const parts = String(header || '').split(',').map(part => part.trim().split('='));
  const stamp = parts.find(([key]) => key === 't')?.[1];
  if (!/^\d{1,12}$/.test(stamp || '') || Math.abs(nowSeconds - Number(stamp)) > 300) return false;
  const expected = createHmac('sha256', secret).update(`${stamp}.`).update(raw).digest();
  return parts.filter(([key]) => key === 'v1').some(([, value]) => {
    if (!/^[0-9a-f]{64}$/.test(value || '')) return false;
    return timingSafeEqual(Buffer.from(value, 'hex'), expected);
  });
}

// POST /api/stripe/webhook. The same Stripe account serves other sites, so an event about a
// session or a payment this table does not know simply changes nothing.
export async function webhook(raw, signature) {
  if (!config.stripeWebhookSecret) throw fail('No webhook secret is set.', 503);
  if (!verifySignature(raw, signature)) throw fail('Bad signature.', 400);
  let event;
  try { event = JSON.parse(raw.toString('utf8')); } catch { throw fail('Body must be JSON.', 400); }
  const object = event?.data?.object || {};
  const intent = typeof object.payment_intent === 'string' ? object.payment_intent : null;
  switch (event?.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      await settle(object); break;
    case 'checkout.session.expired':
      await db.query(`update payments set status = 'expired' where stripe_session = $1 and status = 'open'`, [String(object.id || '')]); break;
    case 'charge.refunded':
      // A part refund leaves the pass as it is.
      if (intent && object.refunded === true) await db.query(`update payments set status = 'refunded' where stripe_payment_intent = $1 and status = 'paid'`, [intent]);
      break;
    case 'charge.dispute.created':
      if (intent) await db.query(`update payments set status = 'disputed' where stripe_payment_intent = $1 and status = 'paid'`, [intent]);
      break;
    default: break;
  }
  return { received: true };
}

// What the support page shows: the open books for this calendar month (UTC) and who is listed.
// `billUsd` is this month's AI bill from the cost ledger. Test payments count only while the
// server runs on a test key, so trying the flow never inflates the real numbers.
export async function view({ user = null, billUsd = 0, month = new Date().toISOString().slice(0, 7) } = {}) {
  const base = { offered: enabled(), testMode: Boolean(config.stripeKey) && testMode(), currency: config.supportCurrency, amounts: config.supportAmounts, month, billUsd: Math.round(billUsd * 100) / 100, received: 0, passes: 0, supporters: [], mine: null };
  if (!db.configured()) return base;
  const live = !base.testMode;
  const sums = await db.one(
    `select coalesce(sum(amount_cents), 0)::int as cents, count(*)::int as passes from payments
     where status = 'paid' and livemode = $1 and currency = $2 and paid_at >= $3::timestamptz`,
    [live, config.supportCurrency, `${month}-01T00:00:00Z`]);
  const supporters = await db.many(
    `select public_name as name, min(paid_at) as since from payments
     where status = 'paid' and livemode = $1 and public_name is not null and not name_hidden
     group by public_name order by min(paid_at) desc limit 200`, [live]);
  const mine = user ? await db.one(`select min(paid_at) as since, count(*)::int as passes from payments where user_id = $1 and status = 'paid' and livemode = $2`, [user.uid, live]) : null;
  return { ...base, received: sums.cents / 100, passes: sums.passes, supporters, mine: mine?.passes ? mine : null };
}

// For the desk: every payment, newest first, and what each month brought in.
export async function list({ limit = 200 } = {}) {
  const payments = await db.many(
    `select p.id, p.kind, p.amount_cents::float / 100 as amount, p.currency, p.status, p.public_name as name, p.name_hidden as "nameHidden",
       p.livemode, p.country, p.story, p.created_at as "at", p.paid_at as "paidAt", u.id as user, u.display_name as "userName"
     from payments p left join users u on u.id = p.user_id
     where p.status <> 'expired' order by p.created_at desc limit $1`, [Math.min(500, Math.max(1, Number(limit) || 200))]);
  const months = await db.many(
    `select to_char(paid_at at time zone 'utc', 'YYYY-MM') as month, currency, livemode, sum(amount_cents)::float / 100 as amount, count(*)::int as passes
     from payments where status = 'paid' group by 1, 2, 3 order by 1 desc limit 36`);
  return { payments, months, status: supportStatus() };
}

export async function hideName(id, hidden) {
  if (!/^[0-9a-f-]{36}$/.test(String(id))) throw fail('Unknown payment.', 404);
  if (!await db.one('update payments set name_hidden = $2 where id = $1 returning id', [id, hidden !== false])) throw fail('Unknown payment.', 404);
}
