import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { approve, attachFakeStripe, createTestApp, pricedItem, v1, type TestApp } from './helpers';
import type { FakeStripe } from '../src/dev/fake-stripe';

// Connecting Stripe from the Payments page, against the dev fake: a key is checked without changing
// anything, turned on only by the passkey, takes a real pledge with the webhook it made, and is
// never readable again.
const KEY = 'rk_test_paste_me_0123456789';
let ctx: TestApp;
let fake: FakeStripe;
const post = (url: string, payload: object = {}) => v1(ctx, 'POST', url, payload, ctx.owner);
const get = () => v1(ctx, 'GET', '/v1/payments', undefined, ctx.owner);
const check = (key: string) => post('/v1/payments/stripe/check', { key });
const NAME = { merchant: 'Example Works Ltd', contact: 'hello@example.com' };

before(async () => {
  ctx = await createTestApp({ env: { UPFUND_SECRET: 'x'.repeat(40), UPFUND_WEBHOOK_URL: 'https://upfund.example' } });
  const { clearRails } = await import('../src/rails');
  fake = await attachFakeStripe(ctx);
  clearRails(); // the fake answers and sends webhooks; nothing is connected yet
  process.env.UPFUND_STRIPE_API = fake.baseUrl;
});
after(async () => {
  await fake.close();
  await ctx.close();
});

test('nothing connected: the page says what a key needs, and an agent can read that but not give a key', async () => {
  const s = (await v1(ctx, 'GET', '/v1/payments')).result;
  assert.equal(s.stripe.on, false);
  assert.deepEqual(s.canConnect, { publicAddress: true, secret: true, host: true });
  assert.ok(s.permissions.some((p: { name: string }) => p.name === 'Webhook Endpoints'));
  assert.equal((await v1(ctx, 'POST', '/v1/payments/stripe/check', { key: KEY })).statusCode, 403);
});

test('a key that is wrong, revoked or missing a permission is refused with what to do, and nothing is kept', async () => {
  assert.equal((await check('pk_test_0123456789')).error, 'stripe_key_public');
  assert.equal((await check('hello there')).error, 'stripe_key_shape');
  assert.equal((await check('rk_test_revoked_012345')).error, 'stripe_key_refused');
  fake.refuse.add('/v1/webhook_endpoints').add('/v1/invoices');
  const r = await check(KEY);
  fake.refuse.clear();
  assert.equal(r.result.ready, false);
  assert.equal(r.result.id, undefined);
  assert.deepEqual(r.result.permissions.filter((p: { ok: boolean }) => !p.ok).map((p: { name: string }) => p.name), ['Invoices', 'Webhook Endpoints']);
  fake.account.charges_enabled = false;
  const live = await check('rk_live_not_ready_0123456');
  fake.account.charges_enabled = true;
  assert.deepEqual([live.result.live, live.result.ready, live.result.waiting], [true, false, true]);
  const { db } = await import('../src/db');
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM payment_setup').get() as { n: number }).n), 0);
});

test('a good key turns on only with the passkey, takes a pledge through the webhook it made, and survives a restart', async () => {
  fake.log.length = 0;
  const c = await check(KEY);
  assert.equal(c.result.ready, true, JSON.stringify(c));
  assert.equal(c.result.accountName, 'Fake Works');
  assert.ok(!JSON.stringify(c).includes(KEY));
  assert.equal([...fake.state.customers.keys()].length + fake.state.webhook_endpoints.size, 0, 'checking makes nothing');

  const asked = await post('/v1/payments/stripe', { id: c.result.id, ...NAME });
  assert.equal(asked.status, 'approval_required');
  assert.match(asked.approval!.effect, /"Fake Works" \(acct_fake\), with test money/);
  assert.equal((await get()).result.stripe.on, false);
  const done = await approve(ctx, asked.approval!.id);
  assert.equal(done.status, 'done', JSON.stringify(done));

  const hook = [...fake.state.webhook_endpoints.values()][0];
  assert.equal(hook.url, 'https://upfund.example/api/webhooks/stripe');
  assert.equal((hook.enabled_events as string[]).length, 10);
  const s = (await get()).result;
  assert.deepEqual([s.stripe.on, s.stripe.source, s.stripe.live, s.merchant, s.contact], [true, 'page', false, NAME.merchant, NAME.contact]);
  assert.ok((await ctx.app.inject({ url: '/privacy' })).body.includes(NAME.contact));

  // Neither the key nor the webhook's secret is anywhere in the database or an answer.
  const { db } = await import('../src/db');
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
  const all = JSON.stringify(tables.map((t) => db.prepare(`SELECT * FROM "${t}"`).all())) + JSON.stringify(s) + JSON.stringify(done);
  assert.ok(!all.includes(KEY) && !all.includes(String(hook.secret)));

  // As after a restart: only what is stored.
  const { clearRails, registerRailsFromEnv } = await import('../src/rails');
  const { registerStored } = await import('../src/payments/stripe-setup');
  clearRails();
  registerRailsFromEnv(ctx.app.log, registerStored);
  assert.equal((await get()).result.stripe.on, true);

  const item = await pricedItem(ctx, 'Dark mode', 20);
  const p = await ctx.app.inject({ method: 'POST', url: `/api/features/${item}/pledge`, payload: { amount_cents: 2000, consent: true } });
  const url = JSON.parse(p.body).checkout_url;
  assert.ok(url, p.body);
  await fetch(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=a%40example.com&behavior=ok&action=save' });
  await fake.idle();
  const row = db.prepare('SELECT status, consent_text FROM pledges').get() as { status: string; consent_text: string };
  assert.equal(row.status, 'active');
  assert.match(row.consent_text, /Example Works Ltd/);
});

test('with a pledge open: no disconnecting, no other account, no switch to real money; the same account may change its key', async () => {
  assert.equal((await post('/v1/payments/stripe/disconnect')).error, 'live_pledges_first');
  const old = [...fake.state.webhook_endpoints.keys()][0];
  const swap = async (key: string) => approve(ctx, (await post('/v1/payments/stripe', { id: (await check(key)).result.id, ...NAME })).approval!.id);

  const live = await swap('rk_live_other_mode_01234');
  assert.match(JSON.stringify(live), /live_pledges_other_account/);
  const customers = new Map(fake.state.customers);
  fake.state.customers.clear(); // another account has never heard of these people
  assert.match(JSON.stringify(await swap('rk_test_other_account_01')), /live_pledges_other_account/);
  for (const [k, v] of customers) fake.state.customers.set(k, v);
  assert.deepEqual([...fake.state.webhook_endpoints.keys()], [old], 'refused before anything was made');

  assert.equal((await swap('rk_test_rolled_key_012345')).status, 'done');
  assert.equal(fake.state.webhook_endpoints.size, 1, 'the old webhook is gone');
  assert.ok(!fake.state.webhook_endpoints.has(old));
});

test('once nothing is open it disconnects, forgetting the key and removing the webhook', async () => {
  const { db } = await import('../src/db');
  db.exec("UPDATE pledges SET status = 'canceled'");
  const asked = await post('/v1/payments/stripe/disconnect');
  assert.equal((await approve(ctx, asked.approval!.id)).status, 'done');
  assert.equal((await get()).result.stripe.on, false);
  assert.equal(fake.state.webhook_endpoints.size, 0);
  assert.equal(db.prepare('SELECT 1 FROM payment_setup').get(), undefined);
});

test('a key set on the host wins, and this page then refuses to change it', async () => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_host';
  assert.equal((await check(KEY)).error, 'stripe_set_by_host');
  delete process.env.STRIPE_SECRET_KEY;
});

test('no public address, or nothing to lock the key with: refused before Stripe is asked', async () => {
  const hook = process.env.UPFUND_WEBHOOK_URL;
  delete process.env.UPFUND_WEBHOOK_URL;
  assert.equal((await check(KEY)).error, 'needs_public_address');
  process.env.UPFUND_WEBHOOK_URL = hook;
  delete process.env.UPFUND_SECRET;
  assert.equal((await check(KEY)).error, 'secret_required');
});
