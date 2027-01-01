import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { attachFakeStripe, body, createTestApp, pricedItem, type TestApp } from './helpers';
import type { FakeStripe } from '../src/dev/fake-stripe';

// The money items of the security review's checklist: L1/L10 (production settings), M4 (one
// writer), M6 (a cap on new checkouts), M7 (PayPal webhook junk), L9 (partial refunds).
let ctx: TestApp;
let fake: FakeStripe;
before(async () => {
  ctx = await createTestApp();
  fake = await attachFakeStripe(ctx);
});
after(async () => {
  await fake.close();
  await ctx.close();
});

test('L10/L1: a public https PUBLIC_URL is production; it must carry PUBLIC_URL and UPFUND_SECRET', async () => {
  const { isProduction, productionProblems } = await import('../src/config');
  const saved = { url: process.env.PUBLIC_URL, secret: process.env.UPFUND_SECRET, env: process.env.NODE_ENV };
  try {
    process.env.PUBLIC_URL = 'http://localhost:4999';
    assert.equal(isProduction(), false);
    process.env.PUBLIC_URL = 'https://board.example.com';
    assert.equal(isProduction(), true, 'no NODE_ENV needed');
    delete process.env.UPFUND_SECRET;
    assert.deepEqual(productionProblems().length, 1);
    process.env.UPFUND_SECRET = 'x'.repeat(32);
    assert.deepEqual(productionProblems(), []);
    process.env.PUBLIC_URL = '';
    process.env.NODE_ENV = 'production';
    assert.match(productionProblems().join(), /PUBLIC_URL/);
  } finally {
    if (saved.url === undefined) delete process.env.PUBLIC_URL;
    else process.env.PUBLIC_URL = saved.url;
    if (saved.secret === undefined) delete process.env.UPFUND_SECRET;
    else process.env.UPFUND_SECRET = saved.secret;
    if (saved.env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved.env;
  }
});

test('M4: one writer per database; a stale lease can be taken over', async () => {
  const { takeWriterLease } = await import('../src/pledges/lease');
  const { db } = await import('../src/db');
  const mine = takeWriterLease();
  assert.equal(mine.ok, true);
  if (mine.ok) mine.release();
  db.prepare("INSERT INTO writer_lease (id, holder, renewed_at) VALUES (1, 'other-machine', ?)").run(new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
  const refused = takeWriterLease();
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.holder, 'other-machine');
  db.prepare("UPDATE writer_lease SET renewed_at = '2000-01-01T00:00:00Z'").run();
  const taken = takeWriterLease();
  assert.equal(taken.ok, true);
  if (taken.ok) taken.release();
  const health = body<{ instance: string }>(await ctx.app.inject({ method: 'GET', url: '/api/health' }));
  assert.ok(health.instance);
  // /api/health is public: it names the process, never the machine (a self-hoster's hostname).
  const { hostname } = await import('node:os');
  assert.ok(!health.instance.includes(hostname()), 'the public instance id must not carry the hostname');
  assert.match(health.instance, /^proc-[0-9a-f]{12}$/);
});

test('M6: new checkouts from one network block are capped per day (IPv4 /24, IPv6 /48)', async () => {
  const id = await pricedItem(ctx, 'Capped', 50);
  const start = (ip: string) => ctx.app.inject({ method: 'POST', url: `/api/features/${id}/pledge`, payload: { amount_cents: 500 }, remoteAddress: ip });
  const { PLEDGE_STARTS_PER_BLOCK_PER_DAY } = await import('../src/pledges');
  for (let i = 0; i < PLEDGE_STARTS_PER_BLOCK_PER_DAY; i++) {
    // Rotating the last octet (and the route's per-address limit) doesn't escape the block cap.
    const res = await start(`198.51.100.${i + 1}`);
    assert.equal(res.statusCode, 200, `start ${i + 1}: ${res.body}`);
  }
  assert.equal(body<{ error: string }>(await start('198.51.100.250')).error, 'too_many_pledges_today');
  assert.equal((await start('198.51.101.1')).statusCode, 200, 'the next block is separate');
});

test('M7: PayPal webhook junk is turned away before any call to PayPal', async () => {
  const { createPaypalRail, registerRail } = await import('../src/rails');
  let verifyCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    if (String(args[0]).includes('verify-webhook-signature')) verifyCalls++;
    return realFetch(...args);
  }) as typeof fetch;
  try {
    registerRail(createPaypalRail({ clientId: 'x', secret: 'y', webhookId: 'WH', env: 'sandbox', apiBase: 'http://127.0.0.1:9' }));
    const send = (headers: Record<string, string>) =>
      ctx.app.inject({ method: 'POST', url: '/api/webhooks/paypal', headers: { 'content-type': 'application/json', ...headers }, payload: JSON.stringify({ id: 'WH-EVT-1', event_type: 'X' }) });
    const good = { 'paypal-transmission-id': 't', 'paypal-transmission-sig': 's', 'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': 'https://api.paypal.com/c', 'paypal-transmission-time': new Date().toISOString() };
    for (const bad of [
      { ...good, 'paypal-cert-url': 'https://evil.example/c' },
      { ...good, 'paypal-cert-url': 'http://api.paypal.com/c' },
      { ...good, 'paypal-transmission-time': '2020-01-01T00:00:00Z' },
      { ...good, 'paypal-auth-algo': 'MD5' },
    ]) {
      assert.equal((await send(bad)).statusCode, 400);
    }
    assert.equal(verifyCalls, 0, 'PayPal was never asked');
  } finally {
    globalThis.fetch = realFetch;
    const { clearRails } = await import('../src/rails');
    clearRails();
  }
});
