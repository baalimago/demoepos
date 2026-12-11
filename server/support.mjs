// Votes as a currency, and the one way money comes in.
//
// Every account has a balance of votes (users.credits). A reader can add any number of them to
// an option of the open poll, as often as they like, on top of the one free vote everyone has.
// Added votes count like any others and are marked on the option; nothing says whose they were.
// Votes are earned by taking part (the option you voted for wins; an option you wrote is
// approved) or bought in packs, 10 for $1 (config.superVotesPerUnit). Reading and the free vote
// never depend on any of it.
//
// Buying goes through Stripe Checkout (their hosted page), so no card data touches this server.
// A row is written to `payments` before the buyer leaves for Stripe and settled when Stripe says
// the session is paid: by the signed webhook (POST /api/stripe/webhook) or when the buyer comes
// back, whichever is first; both are safe to run twice. Nothing is sold until STRIPE_SECRET_KEY
// is set; earning and spending work without it. No Stripe library: the deploy ships no
// node_modules, and a few form-encoded calls do not need one.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { config } from './config.mjs';
import * as db from './db.mjs';
import * as engine from './engine.mjs';

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const testMode = () => /^(sk|rk)_test_/.test(config.stripeKey);
export const enabled = () => Boolean(config.stripeKey) && db.configured();
// What taking part earns.
export const EARN = { won: 2, idea: 5 };

// The last thing that went wrong with Stripe, for /api/status: there is no log access on the edge.
let lastError = null;
const remember = (where, error) => { lastError = { at: new Date().toISOString(), where, error: String(error?.detail || error?.message || error).slice(0, 300) }; };
export const supportStatus = () => ({ keyConfigured: Boolean(config.stripeKey), testMode: testMode(), webhookSecret: Boolean(config.stripeWebhookSecret), selling: enabled(), votesPerUnit: config.superVotesPerUnit, currency: config.supportCurrency, lastError });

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

// ---- the balance ---------------------------------------------------------------------------
// One change to a balance, inside a transaction `t`. The ledger line comes first: if this
// (user, reason, ref) was already written, nothing changes and the answer is null.
async function change(t, userId, delta, reason, ref) {
  if (!await t.one('insert into vote_ledger (user_id, delta, reason, ref) values ($1, $2, $3, $4) on conflict do nothing returning id', [userId, delta, reason, String(ref)])) return null;
  return (await t.one('update users set credits = greatest(credits + $2, 0), updated_at = now() where id = $1 returning credits', [userId, delta])).credits;
}
export const balanceOf = async user => (user ? (await db.one('select credits from users where id = $1', [user.uid]))?.credits ?? 0 : 0);

// Add votes from the balance to one option of the open poll. No limit on how many or how often.
export async function spend({ chapter, question, option, label, votes }, { user = null } = {}) {
  if (!user) throw fail('Sign in to add votes.', 401);
  const count = Number(votes);
  if (!Number.isInteger(count) || count < 1 || count > 1_000_000) throw fail('Say how many votes to add, as a whole number.');
  const { closesAt, ...target } = engine.superTarget(chapter, question, option, typeof label === 'string' ? label : undefined, user.reader);
  const id = randomUUID();
  const left = await db.tx(async t => {
    const row = await t.one('update users set credits = credits - $2, updated_at = now() where id = $1 and credits >= $2 returning credits', [user.uid, count]);
    if (!row) throw fail('You do not have that many votes.', 409);
    await t.query(`insert into vote_ledger (user_id, delta, reason, ref) values ($1, $2, 'spent', $3)`, [user.uid, -count, id]);
    return row.credits;
  });
  // Counted after the balance is taken, so a vote is never counted without being paid for. If the
  // poll closed in between, the votes go back.
  let counted = false;
  try { counted = engine.addSuperVote(id, target, count); } catch { counted = false; }
  if (!counted) {
    await db.tx(t => change(t, user.uid, count, 'returned', id));
    throw fail('This poll has just closed. Your votes are back in your balance.', 409);
  }
  return { balance: left, added: count };
}

// The readers whose option won get a couple of votes each, once per question. Called from the
// tick and from the reader page's refresh; the engine says which closed polls are still owed.
let awarding = false, awardedAt = 0;
export async function awardWins({ force = false } = {}) {
  // Asked on every refresh of the reader page: look at most every ten seconds.
  if (awarding || !db.configured() || (!force && Date.now() - awardedAt < 10_000)) return 0;
  awarding = true; awardedAt = Date.now();
  let given = 0;
  try {
    for (const poll of engine.unawardedWins()) {
      for (const win of poll.wins) {
        if (!win.readers.length) continue;
        const users = await db.many('select id from users where reader_id = any($1::char(32)[]) and status = $2', [win.readers, 'active']);
        for (const user of users) if (await db.tx(t => change(t, user.id, EARN.won, 'won', win.ref)) != null) given += 1;
      }
      engine.markAwarded(poll.chapter);
    }
  } finally { awarding = false; }
  return given;
}
// A reader's own option was approved by a moderator.
export async function awardIdea(reader, ref) {
  if (!db.configured() || !/^[0-9a-f]{32}$/.test(String(reader || ''))) return;
  const user = await db.one(`select id from users where reader_id = $1 and status = 'active'`, [reader]);
  if (user) await db.tx(t => change(t, user.id, EARN.idea, 'idea', ref));
}

// ---- buying --------------------------------------------------------------------------------
// A pack: `amount` whole units of the currency, each worth config.superVotesPerUnit votes.
// `back` is the page to return to (the chapter being read). -> { url } of Stripe's page.
export async function buy({ amount, back }, { user = null, origin } = {}) {
  if (!enabled()) throw fail('Buying votes is not switched on yet.', 503);
  if (!user) throw fail('Sign in to buy votes.', 401);
  const whole = Number(amount);
  if (!Number.isInteger(whole) || whole < 1 || whole > config.superVoteMax) throw fail(`Choose a whole amount from 1 to ${config.superVoteMax}.`);
  const page = typeof back === 'string' && /^\/(chapter\/[1-9][0-9]{0,4}|support)?$/.test(back) ? back : '/';
  const votes = whole * config.superVotesPerUnit, cents = whole * 100;
  const row = await db.one(
    `insert into payments (kind, amount_cents, currency, user_id, target, livemode) values ('votes', $1, $2, $3, $4, $5) returning id`,
    [cents, config.supportCurrency, user.uid, JSON.stringify({ votes }), !testMode()]);
  const params = {
    mode: 'payment',
    success_url: `${origin}${page}?paid={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}${page}`,
    client_reference_id: row.id,
    'metadata[app]': 'demoepos', 'metadata[payment]': row.id,
    'payment_intent_data[metadata][app]': 'demoepos', 'payment_intent_data[metadata][payment]': row.id,
    'payment_intent_data[description]': `Demoepos: ${votes} votes`,
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': config.supportCurrency,
    'line_items[0][price_data][unit_amount]': String(cents),
    'line_items[0][price_data][tax_behavior]': 'inclusive',
    'line_items[0][price_data][product_data][name]': `${votes} votes on Demoepos`,
    'line_items[0][price_data][product_data][description]': 'Votes for your account, to add to any option of a poll whenever you like. They help pay for writing and painting the chapters.',
    'custom_text[submit][message]': 'The votes are added to your account as soon as you pay, so you ask for that to happen at once.',
    ...(config.stripeAutomaticTax ? { 'automatic_tax[enabled]': 'true' } : {}),
  };
  let session;
  try { session = await stripe('/v1/checkout/sessions', params, { idempotencyKey: `demoepos-${row.id}` }); }
  catch (error) { await db.query(`update payments set status = 'expired' where id = $1`, [row.id]).catch(() => {}); throw error; }
  if (!session.url || !/^cs_/.test(String(session.id))) { remember('checkout', 'no session url in the answer'); throw fail('The payment service answered oddly. Nothing was charged.', 502); }
  await db.query('update payments set stripe_session = $2, livemode = $3 where id = $1', [row.id, session.id, session.livemode === true]);
  return { url: session.url };
}

// A Checkout session as Stripe describes it -> our row, paid, and the votes in the buyer's
// balance, in one transaction. Only a paid session settles, and only once.
async function settle(session) {
  if (session?.payment_status !== 'paid') return null;
  const country = /^[A-Z]{2}$/.test(session.customer_details?.address?.country || '') ? session.customer_details.address.country : null;
  const intent = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id || null;
  return db.tx(async t => {
    const row = await t.one(
      `update payments set status = 'paid', paid_at = now(), stripe_payment_intent = $2, country = $3, livemode = $4
       where stripe_session = $1 and status in ('open', 'expired') returning id, kind, user_id, target`,
      [String(session.id || ''), intent, country, session.livemode === true]);
    if (row?.kind === 'votes' && row.user_id) await change(t, row.user_id, row.target.votes, 'bought', row.id);
    return row;
  });
}
// The money of a paid pack went back (refund, dispute): the votes leave the balance, as far as
// they are still there. Votes already added to a poll stay where they are.
async function undo(intent, status) {
  await db.tx(async t => {
    const rows = await t.many(`update payments set status = $2 where stripe_payment_intent = $1 and status = 'paid' returning id, kind, user_id, target`, [intent, status]);
    for (const row of rows) if (row.kind === 'votes' && row.user_id) await change(t, row.user_id, -row.target.votes, 'refunded', row.id);
  });
}

// The buyer is back from Stripe with the session id in the address. Ask Stripe what became of it.
export async function confirm(sessionId) {
  const id = String(sessionId || '');
  if (!/^cs_(test|live)_[A-Za-z0-9]{8,200}$/.test(id)) throw fail('Unknown payment.', 404);
  const read = () => db.one('select status, amount_cents as cents, currency, target from payments where stripe_session = $1', [id]);
  let row = await read();
  if (!row) throw fail('Unknown payment.', 404);
  if (row.status === 'open' && config.stripeKey) {
    if (await settle(await stripe(`/v1/checkout/sessions/${id}`))) row = await read();
  }
  return { status: row.status, amount: row.cents / 100, currency: row.currency, votes: row.target?.votes ?? 0 };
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
      // A part refund leaves the votes as they are.
      if (intent && object.refunded === true) await undo(intent, 'refunded');
      break;
    case 'charge.dispute.created':
      if (intent) await undo(intent, 'disputed');
      break;
    default: break;
  }
  return { received: true };
}

// ---- what the pages show -------------------------------------------------------------------
// For the reader page and /support: how votes work here, the reader's own balance, and the open
// books for this calendar month (UTC). `billUsd` is the month's AI bill from the cost ledger.
// Test payments count only while the server runs on a test key.
export async function view({ user = null, billUsd = 0, month = new Date().toISOString().slice(0, 7) } = {}) {
  const base = {
    votes: db.configured(), buying: enabled(), testMode: Boolean(config.stripeKey) && testMode(), currency: config.supportCurrency,
    votesPerUnit: config.superVotesPerUnit, max: config.superVoteMax, earn: EARN,
    month, billUsd: Math.round(billUsd * 100) / 100, received: 0, packs: 0, mine: null,
  };
  if (!db.configured()) return base;
  const sums = await db.one(
    `select coalesce(sum(amount_cents), 0)::int as cents, count(*)::int as packs from payments
     where status = 'paid' and livemode = $1 and currency = $2 and paid_at >= $3::timestamptz`,
    [!base.testMode, config.supportCurrency, `${month}-01T00:00:00Z`]);
  return { ...base, received: sums.cents / 100, packs: sums.packs, mine: user ? { balance: await balanceOf(user) } : null };
}

// For the desk: every payment, newest first, what each month brought in, and how many votes are out there.
export async function list({ limit = 200 } = {}) {
  const payments = await db.many(
    `select p.id, p.amount_cents::float / 100 as amount, p.currency, p.status, (p.target->>'votes')::int as votes,
       p.livemode, p.country, p.created_at as "at", p.paid_at as "paidAt", u.id as user, u.display_name as "userName"
     from payments p left join users u on u.id = p.user_id
     where p.status <> 'expired' order by p.created_at desc limit $1`, [Math.min(500, Math.max(1, Number(limit) || 200))]);
  const months = await db.many(
    `select to_char(paid_at at time zone 'utc', 'YYYY-MM') as month, currency, livemode, sum(amount_cents)::float / 100 as amount, count(*)::int as packs
     from payments where status = 'paid' group by 1, 2, 3 order by 1 desc limit 36`);
  const ledger = await db.many(`select reason, sum(delta)::int as votes, count(*)::int as times from vote_ledger group by reason order by reason`);
  const held = await db.one('select coalesce(sum(credits), 0)::int as votes, count(*) filter (where credits > 0)::int as accounts from users');
  return { payments, months, ledger, held, status: supportStatus() };
}
