// Votes as a currency, against a stand-in Stripe and the stub OpenRouter: the balance, buying a
// pack (settled on return and by signed webhook, once), adding votes to an option of the open
// poll, how they show, refunds, earning votes when your option wins, the explainer and the desk.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from '../server/vendor/bcryptjs.mjs';
import { startStub } from './stub-openrouter.mjs';
import { startDatabase } from './pg.mjs';

const database = await startDatabase();
const stub = await startStub({ creature: true });

// The stand-in Stripe: creates Checkout sessions, remembers what it was sent, and reports a
// session as paid once the test says so.
const sessions = new Map(), calls = [];
let refuse = false;
const stripe = http.createServer(async (req, res) => {
  const chunks = []; for await (const part of req) chunks.push(part);
  const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
  calls.push({ method: req.method, path: req.url, auth: req.headers.authorization, idempotency: req.headers['idempotency-key'], form });
  const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (refuse) return json(402, { error: { message: 'stand-in says no' } });
  if (req.method === 'POST' && req.url === '/v1/checkout/sessions') {
    const id = `cs_test_${String(sessions.size + 1).padStart(10, 'a')}`;
    const session = { id, url: `https://checkout.stripe.test/${id}`, livemode: false, payment_status: 'unpaid', payment_intent: null };
    sessions.set(id, session);
    return json(200, session);
  }
  const found = sessions.get(req.url.replace('/v1/checkout/sessions/', ''));
  return found ? json(200, found) : json(404, { error: { message: 'No such session' } });
}).listen(0);
await new Promise(resolve => stripe.once('listening', resolve));
const pay = (id, country = 'FI') => Object.assign(sessions.get(id), { payment_status: 'paid', payment_intent: `pi_${id.slice(-6)}`, customer_details: { address: { country } } });

const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-votes-'));
const KEY = 'votes-test-key', WHSEC = 'whsec_test_secret';
Object.assign(process.env, {
  DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60', VOTE_REQUESTS_PER_MINUTE: '500',
  STRIPE_SECRET_KEY: 'sk_test_standin', STRIPE_WEBHOOK_SECRET: WHSEC, STRIPE_BASE_URL: `http://127.0.0.1:${stripe.address().port}`,
  AUTH_JSON: JSON.stringify({ users: [{ name: 'tester', hash: bcrypt.hashSync(KEY, 4), role: 'owner' }] }),
});
const { config } = await import('../server/config.mjs');
const { createServer } = await import('../server/server.mjs');
const { verifySignature } = await import('../server/support.mjs');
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
async function until(check, label, cookie = '') {
  for (let i = 0; i < 300; i += 1) { const view = (await call('/api/story', undefined, cookie)).body; if (check(view)) return view; await fetch(`${base}/api/tick`, { method: 'POST' }); await sleep(25); }
  throw new Error(`timed out waiting for ${label}`);
}
const sign = (raw, secret = WHSEC, at = Math.floor(Date.now() / 1000)) => `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${raw}`).digest('hex')}`;
async function hook(event, signature) {
  const raw = JSON.stringify(event);
  const response = await fetch(`${base}/api/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature ?? sign(raw) }, body: raw });
  return response.status;
}
const balance = async cookie => (await call('/api/support', undefined, cookie)).body.mine?.balance;

try {
  let story = await until(v => v.ballot, 'chapter 1');
  const LABEL = story.ballot.questions[0].options[1].label;

  // The explainer and its one link exist; the status says what is configured without the keys.
  const page = await fetch(`${base}/support`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /How votes work/);
  assert.match(readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'), /href="\/support"/);
  const status = (await call('/api/status')).body.support;
  assert.deepEqual({ key: status.keyConfigured, test: status.testMode, hook: status.webhookSecret, selling: status.selling, per: status.votesPerUnit, currency: status.currency }, { key: true, test: true, hook: true, selling: true, per: 10, currency: 'usd' });
  assert.ok(!JSON.stringify(status).includes('standin') && !JSON.stringify(status).includes(WHSEC));

  // Anyone can read the rules; a balance belongs to an account.
  let view = (await call('/api/support')).body;
  assert.deepEqual({ votes: view.votes, buying: view.buying, testMode: view.testMode, per: view.votesPerUnit, earn: view.earn, received: view.received, mine: view.mine },
    { votes: true, buying: true, testMode: true, per: 10, earn: { won: 2, idea: 5 }, received: 0, mine: null });
  assert.equal((await call('/api/votes/buy', { amount: 5 })).status, 401);
  assert.equal((await call('/api/votes/spend', { chapter: 1, question: 0, option: 1, votes: 1 })).status, 401);
  const a = (await call('/api/account/register', { name: 'Jonas', email: 'jonas@example.com', password: 'a-long-password' })).cookie;
  assert.equal(await balance(a), 0);
  assert.equal((await call('/api/votes/spend', { chapter: 1, question: 0, option: 1, votes: 1 }, a)).status, 409); // nothing to add yet

  // Without a key nothing is sold, and the rest still works.
  const key = config.stripeKey; config.stripeKey = '';
  assert.equal((await call('/api/support')).body.buying, false);
  assert.equal((await call('/api/votes/buy', { amount: 5 }, a)).status, 503);
  config.stripeKey = key;

  // Buying: whole amounts only, no cross-site posts, and the call to Stripe carries the price with VAT included.
  for (const amount of [0, 1.5, '5; drop', 5001]) assert.equal((await call('/api/votes/buy', { amount }, a)).status, 400);
  assert.equal((await call('/api/votes/buy', { amount: 5 }, a, { origin: 'https://evil.example' })).status, 403);
  assert.equal(calls.length, 0);
  const first = await call('/api/votes/buy', { amount: 5, back: '/chapter/1' }, a);
  assert.equal(first.status, 200);
  const sent = calls.at(-1);
  assert.equal(sent.auth, 'Bearer sk_test_standin');
  assert.match(sent.idempotency, /^demoepos-[0-9a-f-]{36}$/);
  assert.equal(sent.form['line_items[0][price_data][unit_amount]'], '500');
  assert.equal(sent.form['line_items[0][price_data][currency]'], 'usd');
  assert.equal(sent.form['line_items[0][price_data][tax_behavior]'], 'inclusive');
  assert.equal(sent.form['line_items[0][price_data][product_data][name]'], '50 votes on Demoepos');
  assert.equal(sent.form.success_url, `${base}/chapter/1?paid={CHECKOUT_SESSION_ID}`);
  const id1 = first.body.url.split('/').pop();
  // A return address that is not one of our pages is replaced by the front page.
  await call('/api/votes/buy', { amount: 1, back: 'https://evil.example/' }, a);
  assert.equal(calls.at(-1).form.cancel_url, `${base}/`);
  const id2 = [...sessions.keys()].at(-1);

  // Coming back before paying changes nothing; after paying the votes are in the balance, once.
  let back = await call('/api/support/confirm', { session: id1 }, a);
  assert.equal(back.body.payment.status, 'open');
  assert.equal(await balance(a), 0);
  pay(id1);
  back = await call('/api/support/confirm', { session: id1 }, a);
  assert.deepEqual(back.body.payment, { status: 'paid', amount: 5, currency: 'usd', votes: 50 });
  assert.equal(back.body.mine.balance, 50);
  assert.equal(back.body.received, 5);
  const asked = calls.length;
  await call('/api/support/confirm', { session: id1 }, a);
  assert.equal(calls.length, asked); // a settled payment is not asked about again
  assert.equal(await balance(a), 50);
  assert.equal((await call('/api/support/confirm', { session: 'cs_test_unknown00' })).status, 404);
  assert.equal((await call('/api/support/confirm', { session: '../../v1/charges' })).status, 404);

  // The webhook: unsigned, wrongly signed and stale messages are refused; a signed one settles, once.
  const done = { type: 'checkout.session.completed', data: { object: pay(id2, 'SE') } };
  assert.equal(await hook(done, 't=1,v1=00'), 400);
  assert.equal(await hook(done, sign(JSON.stringify(done), 'whsec_other')), 400);
  assert.equal(await hook(done, sign(JSON.stringify(done), WHSEC, Math.floor(Date.now() / 1000) - 3600)), 400);
  assert.equal(await balance(a), 50);
  assert.equal(await hook(done), 200);
  assert.equal(await hook(done), 200);
  assert.equal(await balance(a), 60);
  // The same Stripe account serves other sites: an event about someone else's session changes nothing.
  assert.equal(await hook({ type: 'checkout.session.completed', data: { object: { id: 'cs_test_someoneelse', payment_status: 'paid', payment_intent: 'pi_other' } } }), 200);
  assert.equal(await hook({ type: 'invoice.paid', data: { object: { id: 'in_1' } } }), 200);
  assert.equal(await balance(a), 60);
  assert.equal(verifySignature(Buffer.from('{}'), sign('{}'), ''), false);

  // Adding votes to an option: only the one you voted for; any number, as often as you like, never more than you have.
  assert.equal((await call('/api/votes/spend', { chapter: 1, question: 0, option: 1, label: LABEL, votes: 5 }, a)).status, 409); // not voted yet
  assert.equal((await call('/api/vote', { chapter: 1, question: 0, option: 1 }, a)).status, 200);
  assert.equal((await call('/api/vote', { chapter: 1, question: 1, option: 2 }, a)).status, 200);
  assert.equal((await call('/api/votes/spend', { chapter: 1, question: 0, option: 2, votes: 5 }, a)).status, 409); // not the option you picked
  for (const votes of [0, -3, 2.5, 'ten']) assert.equal((await call('/api/votes/spend', { chapter: 1, question: 0, option: 1, votes }, a)).status, 400);
  assert.equal((await call('/api/votes/spend', { chapter: 1, question: 0, option: 1, votes: 61 }, a)).status, 409);
  assert.equal((await call('/api/votes/spend', { chapter: 1, question: 0, option: 1, label: 'Not what the page showed', votes: 5 }, a)).status, 409);
  assert.equal((await call('/api/votes/spend', { chapter: 1, question: 7, option: 1, votes: 5 }, a)).status, 409);
  assert.equal((await call('/api/votes/spend', { chapter: 2, question: 0, option: 1, votes: 5 }, a)).status, 409);
  assert.equal(await balance(a), 60);
  let spent = await call('/api/votes/spend', { chapter: 1, question: 0, option: 1, label: LABEL, votes: 25 }, a);
  assert.equal(spent.status, 200);
  assert.deepEqual({ balance: spent.body.balance, added: spent.body.added }, { balance: 35, added: 25 });
  assert.deepEqual(spent.body.story.ballot.questions[0].options.map(option => [option.votes, option.superVotes, option.supers]), [[0, 0, 0], [26, 25, 1], [0, 0, 0]]); // your own vote plus 25 added
  for (let i = 0; i < 12; i += 1) assert.equal((await call('/api/votes/spend', { chapter: 1, question: 1, option: 2, votes: 1 }, a)).status, 200); // no limit on how often
  assert.equal(await balance(a), 23);
  // The free vote sits on top, and everyone sees the same numbers without a name on them.
  assert.equal((await call('/api/vote', { chapter: 1, question: 0, option: 1 }, a)).status, 200);
  assert.equal((await call('/api/vote', { chapter: 1, question: 2, option: 0 }, a)).status, 200);
  const b = await call('/api/vote', { chapter: 1, question: 0, option: 0 });
  story = (await call('/api/story', undefined, b.cookie)).body;
  assert.deepEqual(story.ballot.questions.map(question => question.options.map(option => [option.votes, option.superVotes])), [[[1, 0], [26, 25], [0, 0]], [[0, 0], [0, 0], [13, 12]], [[1, 0], [0, 0], [0, 0]]]);
  assert.ok(!JSON.stringify(story).includes('Jonas'));

  // A full refund takes the pack's votes back out of the balance, as far as they are still there.
  assert.equal(await hook({ type: 'charge.refunded', data: { object: { payment_intent: sessions.get(id2).payment_intent, refunded: false } } }), 200);
  assert.equal(await balance(a), 23);
  assert.equal(await hook({ type: 'charge.refunded', data: { object: { payment_intent: sessions.get(id2).payment_intent, refunded: true } } }), 200);
  assert.equal(await balance(a), 13);
  assert.equal(await hook({ type: 'charge.dispute.created', data: { object: { payment_intent: sessions.get(id1).payment_intent } } }), 200);
  assert.equal(await balance(a), 0); // 50 were owed back, 13 were left
  assert.equal((await call('/api/support')).body.received, 0);

  // Stripe refusing leaves no open row behind and says nothing was charged.
  refuse = true;
  const refused = await call('/api/votes/buy', { amount: 5 }, a);
  assert.equal(refused.status, 502);
  assert.match(refused.body.error, /Nothing was charged/);
  refuse = false;
  assert.match((await call('/api/status')).body.support.lastError.error, /stand-in says no/);

  // The poll closes. Added votes decided questions 0 and 1; the closed poll says how many were added.
  const admin = (await call('/api/admin/login', { name: 'tester', key: KEY })).cookie;
  assert.equal((await call('/api/admin/generate', {}, admin)).status, 200);
  story = await until(v => v.chapters[0]?.poll, 'the poll to close', a);
  assert.deepEqual(story.chapters[0].poll.questions.map(question => question.winner), [1, 2, 0]);
  assert.deepEqual(story.chapters[0].poll.questions[0].options.map(option => [option.votes, option.superVotes]), [[1, 0], [26, 25], [0, 0]]);
  assert.equal((await call('/api/votes/spend', { chapter: 1, question: 0, option: 1, votes: 1 }, a)).status, 409);

  // Earning: Jonas voted for the winner of all three questions, so two votes for each, once. The
  // anonymous reader has no account and earns nothing.
  await fetch(`${base}/api/tick`, { method: 'POST' });
  for (let i = 0; i < 100 && await balance(a) !== 6; i += 1) await sleep(20);
  assert.equal(await balance(a), 6);
  await fetch(`${base}/api/tick`, { method: 'POST' });
  await sleep(150);
  assert.equal(await balance(a), 6);

  // The desk: needs a desk session; lists payments, months, the ledger and what is held.
  assert.equal((await call('/api/admin/support', undefined, a)).status, 403);
  assert.equal((await call('/api/admin/support')).status, 401);
  const desk = (await call('/api/admin/support', undefined, admin)).body;
  assert.deepEqual(desk.payments.map(item => [item.amount, item.votes, item.status, item.country, item.userName]).sort(), [[1, 10, 'refunded', 'SE', 'Jonas'], [5, 50, 'disputed', 'FI', 'Jonas']].sort());
  assert.deepEqual(desk.held, { votes: 6, accounts: 1 });
  assert.deepEqual(Object.fromEntries(desk.ledger.map(row => [row.reason, row.votes])), { bought: 60, refunded: -60, spent: -37, won: 6 });
  assert.equal(desk.status.testMode, true);

  // Test payments never count once the server runs on a live key.
  config.stripeKey = 'sk_live_standin';
  view = (await call('/api/support')).body;
  assert.deepEqual({ testMode: view.testMode, received: view.received }, { testMode: false, received: 0 });
  console.log('ok: support');
} finally {
  server.close(); stripe.close(); stub.close();
  const { close } = await import('../server/db.mjs'); await close();
  await database.stop();
  rmSync(dataDir, { recursive: true, force: true });
}
