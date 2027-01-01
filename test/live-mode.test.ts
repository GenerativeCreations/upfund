import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { attachFakeStripe, body, createTestApp, maintainer, pricedItem, PROJECT_SLUG, type TestApp } from './helpers';
import type { FakeStripe } from '../src/dev/fake-stripe';

// A server on a live key, end to end through the real routes: the same flow as everywhere else, with
// a made-up live key against the local fake (nothing real is called). Pledges are marked live, and
// test-mode records from before the switch are never counted, charged or changed.
let ctx: TestApp;
let fake: FakeStripe;
let item = '';
before(async () => {
  ctx = await createTestApp();
  fake = await attachFakeStripe(ctx, { live: true });
  item = await pricedItem(ctx, 'Real money', 50);
});
after(async () => {
  await fake.close();
  await ctx.close();
});
const db = async () => (await import('../src/db')).db;
const row = async (id: string) => (await db()).prepare('SELECT status, livemode, payment_ref FROM pledges WHERE id = ?').get(id) as { status: string; livemode: number; payment_ref: string | null };
const onBoard = async () => {
  const f = body<{ features: { id: string; pledged_cents: number; collected_cents: number; backers: number }[] }>(await ctx.app.inject({ method: 'GET', url: `/api/projects/${PROJECT_SLUG}` })).features.find((x) => x.id === item)!;
  return [f.pledged_cents, f.collected_cents, f.backers];
};

test('a live pledge is saved, shown, and charged once at ship; a test-mode one on the same item is left out of all of it', async () => {
  const health = body<{ pledges: { rails: { name: string; test_mode: boolean }[] } }>(await ctx.app.inject({ method: 'GET', url: '/api/health' }));
  assert.deepEqual(health.pledges.rails.map((r) => [r.name, r.test_mode]), [['stripe', false]]);
  // Left from when this server ran on a test key.
  const d = await db();
  const old = crypto.randomUUID();
  d.prepare("INSERT INTO pledges (id, feature_id, amount_cents, status, rail, livemode, consent_text, deadline_at, payment_method_ref, checkout_ref, customer_ref, activated_at) VALUES (?, ?, 4000, 'active', 'stripe', 0, 'ok', '2099-01-01T00:00:00Z', 'pm_test', 'cs_test', 'cus_test', '2026-01-01T00:00:00Z')").run(old, item);

  const started = body<{ pledge_id: string; checkout_url: string }>(await ctx.app.inject({ method: 'POST', url: `/api/features/${item}/pledge`, payload: { amount_cents: 2500 } }));
  await fetch(`${fake.baseUrl}/checkout/${started.checkout_url.split('/checkout/')[1]}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: 'b@example.test', behavior: 'ok', action: 'save' }), redirect: 'manual' });
  await fake.idle();
  assert.deepEqual({ ...(await row(started.pledge_id)) }, { status: 'active', livemode: 1, payment_ref: null });
  assert.deepEqual(await onBoard(), [2500, 0, 1], 'the live pledge only');

  assert.equal((await maintainer(ctx, 'POST', `/v1/items/${item}/ship`, { url: 'https://example.com/r' })).statusCode, 200);
  await fake.idle();
  assert.equal((await row(started.pledge_id)).status, 'collected');
  assert.deepEqual(await onBoard(), [0, 2500, 1]);
  assert.deepEqual({ ...(await row(old)) }, { status: 'released', livemode: 0, payment_ref: null }, 'let go, never charged on the live key');
  assert.equal(fake.log.filter((l) => l === 'POST /v1/payment_intents').length, 1, 'one charge');
});
