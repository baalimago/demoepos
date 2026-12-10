// Supporter passes against a stand-in Stripe: nothing offered without a key, the checkout call,
// settling on return and by signed webhook, refunds, the open books, the supporters list, the desk.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from '../server/vendor/bcryptjs.mjs';
import { startDatabase } from './pg.mjs';

const database = await startDatabase();

// The stand-in: creates Checkout sessions, remembers what it was sent, and reports a session as
// paid once the test says so.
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
    const session = { id, url: `https://checkout.stripe.test/${id}`, livemode: false, payment_status: 'unpaid', payment_intent: null, metadata: { payment: form['metadata[payment]'] } };
    sessions.set(id, session);
    return json(200, session);
  }
  const found = sessions.get(req.url.replace('/v1/checkout/sessions/', ''));
  return found ? json(200, found) : json(404, { error: { message: 'No such session' } });
}).listen(0);
await new Promise(resolve => stripe.once('listening', resolve));
const pay = (id, country = 'FI') => Object.assign(sessions.get(id), { payment_status: 'paid', payment_intent: `pi_${id.slice(-6)}`, customer_details: { address: { country } } });

const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-support-'));
const KEY = 'support-test-key', WHSEC = 'whsec_test_secret';
Object.assign(process.env, {
  DATA_DIR: dataDir, OPENROUTER_API_KEY: '', OPENROUTER_BASE_URL: 'http://127.0.0.1:9', VOTE_REQUESTS_PER_MINUTE: '500',
  STRIPE_SECRET_KEY: 'sk_test_standin', STRIPE_WEBHOOK_SECRET: WHSEC, STRIPE_BASE_URL: `http://127.0.0.1:${stripe.address().port}`,
  AUTH_JSON: JSON.stringify({ users: [{ name: 'tester', hash: bcrypt.hashSync(KEY, 4), role: 'owner' }] }),
});
const { config } = await import('../server/config.mjs');
const { createServer } = await import('../server/server.mjs');
const { verifySignature } = await import('../server/support.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
let cookie = '';
async function call(path, body, headers = {}) {
  const response = await fetch(base + path, body === undefined ? { headers: { cookie, ...headers } }
    : { method: 'POST', headers: { 'content-type': 'application/json', cookie, ...headers }, body: JSON.stringify(body) });
  const setCookie = response.headers.getSetCookie().map(line => line.split(';')[0]).filter(pair => !pair.endsWith('=')).join('; ');
  return { status: response.status, body: await response.json().catch(() => null), setCookie };
}
const sign = (raw, secret = WHSEC, at = Math.floor(Date.now() / 1000)) => `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${raw}`).digest('hex')}`;
async function hook(event, signature) {
  const raw = JSON.stringify(event);
  const response = await fetch(`${base}/api/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature ?? sign(raw) }, body: raw });
  return response.status;
}

try {
  // The page and its one link exist, and the status says what is configured without the key itself.
  const page = await fetch(`${base}/support`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Keep the story going/);
  assert.match(readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'), /href="\/support"/);
  const status = (await call('/api/status')).body.support;
  assert.deepEqual({ key: status.keyConfigured, test: status.testMode, hook: status.webhookSecret, offered: status.offered }, { key: true, test: true, hook: true, offered: true });
  assert.ok(!JSON.stringify(status).includes('standin') && !JSON.stringify(status).includes(WHSEC));

  // Without a key nothing is offered, and the books still show.
  const key = config.stripeKey; config.stripeKey = '';
  let view = (await call('/api/support')).body;
  assert.equal(view.offered, false);
  assert.equal(view.billUsd, 0);
  assert.equal((await call('/api/support/checkout', { amount: 5 })).status, 503);
  config.stripeKey = key;

  // The open books before anyone bought anything.
  view = (await call('/api/support')).body;
  assert.deepEqual({ offered: view.offered, testMode: view.testMode, amounts: view.amounts, currency: view.currency, received: view.received, passes: view.passes, supporters: view.supporters, mine: view.mine },
    { offered: true, testMode: true, amounts: [5, 10, 20], currency: 'eur', received: 0, passes: 0, supporters: [], mine: null });

  // Only the amounts on the page; a listed name must be given; cross-site posts are refused.
  assert.equal((await call('/api/support/checkout', { amount: 1 })).status, 400);
  assert.equal((await call('/api/support/checkout', { amount: '5; drop' })).status, 400);
  assert.equal((await call('/api/support/checkout', { amount: 5, listed: true, name: '   ' })).status, 400);
  assert.equal((await call('/api/support/checkout', { amount: 5 }, { origin: 'https://evil.example' })).status, 403);
  assert.equal(calls.length, 0);

  // A pass without an account: the call to Stripe carries the price with VAT included and where to come back to.
  const first = await call('/api/support/checkout', { amount: 5, listed: true, name: '  Mira‮ of the   Reef ' });
  assert.equal(first.status, 200);
  assert.match(first.body.url, /^https:\/\/checkout\.stripe\.test\/cs_test_/);
  const sent = calls.at(-1);
  assert.equal(sent.auth, 'Bearer sk_test_standin');
  assert.match(sent.idempotency, /^demoepos-[0-9a-f-]{36}$/);
  assert.equal(sent.form.mode, 'payment');
  assert.equal(sent.form['line_items[0][price_data][unit_amount]'], '500');
  assert.equal(sent.form['line_items[0][price_data][currency]'], 'eur');
  assert.equal(sent.form['line_items[0][price_data][tax_behavior]'], 'inclusive');
  assert.equal(sent.form.success_url, `${base}/support?thanks={CHECKOUT_SESSION_ID}`);
  assert.equal(sent.form['automatic_tax[enabled]'], undefined);
  const id1 = first.body.url.split('/').pop();

  // Coming back before paying changes nothing; after paying it settles, once.
  let back = await call('/api/support/confirm', { session: id1 });
  assert.equal(back.body.payment.status, 'open');
  assert.equal(back.body.passes, 0);
  pay(id1);
  back = await call('/api/support/confirm', { session: id1 });
  assert.deepEqual(back.body.payment, { status: 'paid', name: 'Mira of the Reef', amount: 5, currency: 'eur' });
  assert.equal(back.body.received, 5);
  assert.equal(back.body.passes, 1);
  assert.deepEqual(back.body.supporters.map(person => person.name), ['Mira of the Reef']);
  const asked = calls.length;
  back = await call('/api/support/confirm', { session: id1 });
  assert.equal(back.body.passes, 1);
  assert.equal(calls.length, asked); // a settled payment is not asked about again
  assert.equal((await call('/api/support/confirm', { session: 'cs_test_unknown00' })).status, 404);
  assert.equal((await call('/api/support/confirm', { session: '../../v1/charges' })).status, 404);

  // A signed-in reader's pass is theirs, and unlisted by default.
  const reader = await call('/api/account/register', { name: 'Jonas', email: 'jonas@example.com', password: 'a-long-password' });
  assert.equal(reader.status, 200);
  cookie = reader.setCookie;
  const second = await call('/api/support/checkout', { amount: 10, name: 'ignored when not listed' });
  const id2 = second.body.url.split('/').pop();

  // The webhook: unsigned, wrongly signed and stale messages are refused; a signed one settles.
  const done = { type: 'checkout.session.completed', data: { object: pay(id2, 'SE') } };
  assert.equal(await hook(done, 't=1,v1=00'), 400);
  assert.equal(await hook(done, sign(JSON.stringify(done), 'whsec_other')), 400);
  assert.equal(await hook(done, sign(JSON.stringify(done), WHSEC, Math.floor(Date.now() / 1000) - 3600)), 400);
  assert.equal((await call('/api/support')).body.passes, 1);
  assert.equal(await hook(done), 200);
  assert.equal(await hook(done), 200); // delivered twice: counted once
  view = (await call('/api/support')).body;
  assert.equal(view.received, 15);
  assert.equal(view.passes, 2);
  assert.equal(view.mine.passes, 1);
  assert.deepEqual(view.supporters.map(person => person.name), ['Mira of the Reef']);
  // The same Stripe account serves other sites: an event about someone else's session changes nothing.
  assert.equal(await hook({ type: 'checkout.session.completed', data: { object: { id: 'cs_test_someoneelse', payment_status: 'paid', payment_intent: 'pi_other' } } }), 200);
  assert.equal(await hook({ type: 'invoice.paid', data: { object: { id: 'in_1' } } }), 200);
  assert.equal((await call('/api/support')).body.passes, 2);
  assert.equal(verifySignature(Buffer.from('{}'), sign('{}'), ''), false);

  // A part refund leaves the pass; a full refund takes it out of the books.
  const intent2 = sessions.get(id2).payment_intent;
  assert.equal(await hook({ type: 'charge.refunded', data: { object: { payment_intent: intent2, refunded: false } } }), 200);
  assert.equal((await call('/api/support')).body.passes, 2);
  assert.equal(await hook({ type: 'charge.refunded', data: { object: { payment_intent: intent2, refunded: true } } }), 200);
  view = (await call('/api/support')).body;
  assert.equal(view.received, 5);
  assert.equal(view.mine, null);

  // Stripe refusing leaves no open row behind and says nothing was charged.
  refuse = true;
  const refused = await call('/api/support/checkout', { amount: 5 });
  assert.equal(refused.status, 502);
  assert.match(refused.body.error, /Nothing was charged/);
  refuse = false;
  assert.match((await call('/api/status')).body.support.lastError.error, /stand-in says no/);

  // The desk: needs a desk session; lists payments and months; a name can be hidden and shown again.
  assert.equal((await call('/api/admin/support')).status, 403);
  cookie = '';
  assert.equal((await call('/api/admin/support')).status, 401);
  cookie = (await call('/api/admin/login', { name: 'tester', key: KEY })).setCookie;
  const desk = (await call('/api/admin/support')).body;
  assert.deepEqual(desk.payments.map(item => [item.amount, item.status, item.country, item.name]).sort(), [[10, 'refunded', 'SE', null], [5, 'paid', 'FI', 'Mira of the Reef']].sort());
  assert.equal(desk.months[0].amount, 5);
  assert.equal(desk.status.testMode, true);
  const mira = desk.payments.find(item => item.name);
  assert.equal((await call('/api/admin/support/name', { id: mira.id, hidden: true })).status, 200);
  assert.deepEqual((await call('/api/support')).body.supporters, []);
  assert.equal((await call('/api/admin/support/name', { id: mira.id, hidden: false })).status, 200);
  assert.equal((await call('/api/support')).body.supporters.length, 1);
  assert.equal((await call('/api/admin/support/name', { id: 'nope' })).status, 404);

  // Test payments never count once the server runs on a live key.
  config.stripeKey = 'sk_live_standin';
  view = (await call('/api/support')).body;
  assert.deepEqual({ testMode: view.testMode, received: view.received, supporters: view.supporters }, { testMode: false, received: 0, supporters: [] });
  console.log('support: ok');
} finally {
  server.close(); stripe.close();
  const { close } = await import('../server/db.mjs'); await close();
  await database.stop();
  rmSync(dataDir, { recursive: true, force: true });
}
