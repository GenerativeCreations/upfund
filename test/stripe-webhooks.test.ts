import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { attachFakeStripe, body, createTestApp, maintainer, pricedItem, PROJECT_SLUG, v1, type TestApp } from './helpers';
import type { FakeStripe } from '../src/dev/fake-stripe';

// What Stripe says after the money moved (refunds, disputes), through the real webhook route with a
// real signature, and the events that route turns away. Then notices really sent by email.
let ctx: TestApp;
let fake: FakeStripe;
let ref = '';
let pledgeId = '';
const SECRET = 'whsec_test_fixture';
before(async () => {
  ctx = await createTestApp();
  fake = await attachFakeStripe(ctx);
  const id = await pricedItem(ctx, 'Charged', 20);
  pledgeId = await pledge(id, 2000, 'backer@example.test');
  assert.equal((await maintainer(ctx, 'POST', `/v1/items/${id}/ship`, { url: 'https://example.com/r' })).statusCode, 200);
  await fake.idle();
  ref = String((await row()).payment_ref);
});
after(async () => {
  await fake.close();
  await ctx.close();
});

let ips = 0;
async function pledge(featureId: string, cents: number, email: string) {
  const res = await ctx.app.inject({ method: 'POST', url: `/api/features/${featureId}/pledge`, payload: { amount_cents: cents }, remoteAddress: `10.6.0.${++ips}` });
  const b = body<{ pledge_id: string; checkout_url: string }>(res);
  await fetch(`${fake.baseUrl}/checkout/${b.checkout_url.split('/checkout/')[1]}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email, behavior: 'ok', action: 'save' }), redirect: 'manual' });
  await fake.idle();
  return b.pledge_id;
}
const row = async (id = pledgeId) => (await import('../src/db')).db.prepare('SELECT * FROM pledges WHERE id = ?').get(id) as Record<string, string | null>;
let events = 0;
async function send(type: string, object: object, o: { at?: number; livemode?: boolean } = {}) {
  const payload = JSON.stringify({ id: `evt_probe_${++events}`, object: 'event', api_version: '2025-02-24.acacia', created: 1, livemode: o.livemode ?? false, type, data: { object } });
  const t = o.at ?? Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', SECRET).update(`${t}.${payload}`).digest('hex');
  const res = await ctx.app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${v1}` }, payload });
  return { code: res.statusCode, ...body<{ result?: string; error?: string; ignored?: string }>(res) };
}
const money = async () => [(await row()).status, (await row()).last_error];

test('a dispute takes the pledge off collected; lost leaves it there; won brings it back', async () => {
  assert.equal((await row()).status, 'collected');
  assert.equal((await send('charge.dispute.created', { payment_intent: ref, status: 'needs_response' })).result, 'disputed');
  assert.equal((await row()).status, 'disputed');
  assert.equal((await send('charge.dispute.closed', { payment_intent: ref, status: 'lost' })).result, 'dispute_lost');
  assert.equal((await row()).status, 'disputed');
  assert.equal((await send('charge.dispute.closed', { payment_intent: ref, status: 'won' })).result, 'collected');
  assert.equal((await row()).status, 'collected');
});

test('a partial refund is marked with the total so far; a full one ends it as refunded', async () => {
  await send('charge.refunded', { payment_intent: ref, refunded: false, amount_refunded: 500 });
  assert.deepEqual(await money(), ['collected', 'partially_refunded: 500']);
  await send('charge.refunded', { payment_intent: ref, refunded: false, amount_refunded: 800 });
  assert.deepEqual(await money(), ['collected', 'partially_refunded: 800']);
  assert.equal((await send('charge.refunded', { payment_intent: 'pi_someone_else', refunded: true, amount_refunded: 2000 })).result, 'ignored');
  assert.equal((await send('charge.refunded', { payment_intent: ref, refunded: true, amount_refunded: 2000 })).result, 'refunded');
  assert.equal((await row()).status, 'refunded');
});

test('an event signed outside the replay window, or from live mode, changes nothing', async () => {
  const { db } = await import('../src/db');
  db.prepare("UPDATE pledges SET status = 'collected' WHERE id = ?").run(pledgeId);
  const refund = { payment_intent: ref, refunded: true, amount_refunded: 2000 };
  const stale = await send('charge.refunded', refund, { at: Math.floor(Date.now() / 1000) - 3600 });
  assert.deepEqual([stale.code, stale.error], [400, 'bad_signature'], 'a true signature, an hour old');
  assert.equal((await send('charge.refunded', refund, { livemode: true })).ignored, 'mode_mismatch');
  assert.equal((await row()).status, 'collected');
});

test('with an email provider, an extension is emailed and the pledge moves at once; a refusal leaves the notice waiting', async () => {
  const realFetch = globalThis.fetch;
  const sent: { to: string[]; subject: string; text: string }[] = [];
  let status = 200;
  Object.assign(process.env, { RESEND_API_KEY: 'test-key', PLEDGE_EMAIL_FROM: 'board@example.test' });
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).startsWith('https://api.resend.com')) return realFetch(url, init);
    if (status === 200) sent.push(JSON.parse(String(init?.body)));
    return new Response('{}', { status });
  }) as typeof fetch;
  try {
    const waiting = async () => ((await v1(ctx, 'GET', '/v1/notices', undefined, ctx.owner)).result.notices as { pledge_id: string; error: string }[]).filter((n) => n.pledge_id === p);
    const id = await pricedItem(ctx, 'Emailed', 50, 30);
    const p = await pledge(id, 1000, 'told@example.test');
    const extend = async () => body<{ deadline_at: string; notified: number; awaiting_delivery: number }>(await maintainer(ctx, 'POST', `/v1/items/${id}/extend`, { days: 5 }));
    const first = await extend();
    assert.deepEqual([first.notified, first.awaiting_delivery], [1, 0]);
    assert.deepEqual(sent.map((m) => m.to), [['told@example.test']]);
    assert.match(sent[0].text, new RegExp(`/pledge/manage\\?pledge=${p}&t=`), 'with the cancel link');
    assert.equal((await row(p)).deadline_at, first.deadline_at);
    assert.deepEqual(await waiting(), []);
    status = 503;
    const second = await extend();
    assert.deepEqual([second.notified, second.awaiting_delivery], [0, 1]);
    assert.equal((await row(p)).deadline_at, first.deadline_at, 'not told, so not moved');
    assert.match((await waiting())[0].error, /resend 503/);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.RESEND_API_KEY;
    delete process.env.PLEDGE_EMAIL_FROM;
  }
});

test('CORS_ORIGINS: only the sites listed may read an answer', async () => {
  const { buildApp } = await import('../src/app');
  process.env.CORS_ORIGINS = 'https://me.example.test, https://blog.example.test';
  const app = await buildApp({ logger: false }).finally(() => delete process.env.CORS_ORIGINS);
  try {
    const allowed = async (origin: string) => (await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_SLUG}`, headers: { origin } })).headers['access-control-allow-origin'];
    assert.equal(await allowed('https://blog.example.test'), 'https://blog.example.test');
    assert.equal(await allowed('https://else.example.test'), undefined);
    const ask = await app.inject({ method: 'OPTIONS', url: `/api/projects/${PROJECT_SLUG}/similar`, headers: { origin: 'https://else.example.test', 'access-control-request-method': 'POST' } });
    assert.equal(ask.headers['access-control-allow-origin'], undefined, 'nor send one a form');
  } finally {
    await app.close();
  }
});

test('a triage token under 20 characters counts as unset; CORS answers any site by default', async () => {
  const saved = process.env.UPFUND_TRIAGE_TOKEN;
  const whoami = async (token: string) => (await ctx.app.inject({ method: 'GET', url: '/v1/approvals', headers: { authorization: `Bearer ${token}` } })).statusCode;
  try {
    process.env.UPFUND_TRIAGE_TOKEN = 'a'.repeat(19);
    assert.equal(await whoami('a'.repeat(19)), 401);
    process.env.UPFUND_TRIAGE_TOKEN = 'a'.repeat(20);
    assert.equal(await whoami('a'.repeat(20)), 200);
  } finally {
    process.env.UPFUND_TRIAGE_TOKEN = saved;
  }
  const res = await ctx.app.inject({ method: 'GET', url: `/api/projects/${PROJECT_SLUG}`, headers: { origin: 'https://some-site.test' } });
  assert.equal(res.headers['access-control-allow-origin'], 'https://some-site.test');
  assert.equal(res.headers['access-control-allow-credentials'], undefined, 'and never with cookies');
});
