import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { attachFakeStripe, createTestApp, maintainer, v1, type TestApp } from './helpers';
import type { FakeStripe } from '../src/dev/fake-stripe';
import { divide, sheetProblem, splitSale, type Sheet } from '../src/remixes/split';

// Ana made a character. Ben made a comic with it. Cy made a film from Ben's comic, and sells it.
const SHEET: Sheet = {
  title: 'Night Ferry, the film',
  sold: 'film',
  works: [
    { work: 'film', title: 'Night Ferry, the film', creator: 'Cy', share: 20, from: [{ work: 'comic', percent: 100 }] },
    { work: 'comic', title: 'Night Ferry, the comic', creator: 'Ben', share: 20, from: [{ work: 'ana', percent: 100 }] },
    { work: 'ana', title: 'The ferryman', creator: 'Ana', share: 20, from: [] },
  ],
};
const parts = (cents: number, s: Sheet) => splitSale(cents, s).map((p) => p.cents);

test('a sale is split all the way down: $80, $16 and $4 of $100', () => {
  assert.deepEqual(parts(10_000, SHEET), [8000, 1600, 400]);
});

test('every split adds up to the cent, whatever the numbers', () => {
  const w = (work: string, share: number, ...from: [string, number][]) => ({ work, title: work, creator: '', share, from: from.map(([x, percent]) => ({ work: x, percent })) });
  const diamond: Sheet = { title: 't', sold: 'a', works: [w('a', 33.3, ['b', 33.33], ['c', 66.67]), w('b', 20, ['d', 100]), w('c', 7, ['d', 50], ['b', 50]), w('d', 0)] };
  assert.equal(sheetProblem(diamond), null);
  for (let c = 0; c < 3000; c += 7) assert.equal(parts(c, diamond).reduce((a, b) => a + b, 0), c);
  // Two works made from each other: nobody is paid back their own money, and it ends.
  const ring: Sheet = { title: 't', sold: 'a', works: [w('a', 20, ['b', 100]), w('b', 20, ['a', 100])] };
  assert.deepEqual(parts(1000, ring), [800, 200]);
  assert.deepEqual(divide(100, [1, 1, 1]), [34, 33, 33]);
});

test('a sheet that would pay the wrong amount is refused', () => {
  const change = (f: (s: Sheet) => void) => { const s = structuredClone(SHEET); f(s); return sheetProblem(s); };
  assert.equal(change((s) => (s.works[0].from[0].percent = 90)), 'split_is_not_100');
  assert.equal(change((s) => (s.works[0].share = 95)), 'share_out_of_range');
  assert.equal(change((s) => (s.works[1].from[0].work = 'nobody')), 'source_missing');
  assert.equal(change((s) => (s.sold = 'nobody')), 'sold_work_missing');
});

let ctx: TestApp;
let fake: FakeStripe;
const who: Record<string, { id: string; link: string }> = {};
before(async () => {
  ctx = await createTestApp();
  fake = await attachFakeStripe(ctx);
  for (const name of ['Ana', 'Ben']) who[name] = JSON.parse((await maintainer(ctx, 'POST', '/v1/remix-creators', { name, email: `${name}@example.test`, country: 'us' }, 'owner')).body);
});
after(async () => {
  await fake.close();
  await ctx.close();
});

const form = (url: string, fields: Record<string, string>) => ctx.app.inject({ method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(fields).toString() });
const linkIn = (page: string) => /<a href="([^"]+)">Continue/.exec(page)![1].replace(/&amp;/g, '&');
const post = (url: string, fields: Record<string, string>) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields), redirect: 'manual' });
async function ready(name: string) {
  const { id, link } = who[name], path = link.replace('http://localhost:4999', '');
  await post(linkIn((await form(`/remix/payee/${id}`, { t: new URL(link).searchParams.get('t')! })).body), { done: '1' });
  return (await ctx.app.inject(path)).body;
}
const open = (slug: string, more: object = {}) => maintainer(ctx, 'POST', '/v1/remixes', { slug, price_cents: 10_000, sheet: SHEET, payees: { film: 'owner', comic: who.Ben.id, ana: who.Ana.id }, delivery_url: 'https://example.com/film', ...more });
/** Buys one, and answers the receipt's address. */
async function buy(slug: string) {
  const res = await post(linkIn((await form(`/remix/${slug}/buy`, {})).body), { email: 'dee@example.test' });
  await fake.idle();
  return res.headers.get('location')!.replace('http://localhost:4999', '');
}
const sales = async (slug: string) => (JSON.parse((await maintainer(ctx, 'GET', '/v1/remixes')).body) as { remixes: { slug: string; sales: any[] }[] }).remixes.find((r) => r.slug === slug)!.sales;
const paidOut = (s: any) => s.payouts.map((p: any) => [p.cents, p.status]);
const refund = async (more: Record<string, string> = {}) => {
  const pi = [...fake.state.payment_intents.values()].at(-1)!;
  await fetch(`${fake.baseUrl}/v1/refunds`, { method: 'POST', body: new URLSearchParams({ payment_intent: pi.id, ...more }) });
  await fake.idle();
};
const failNext = (path: string) => fetch(`${fake.baseUrl}/_dev/fail-next`, { method: 'POST', body: new URLSearchParams({ path }) });

test('nothing opens before everyone in it can be paid', async () => {
  const no = await open('film');
  assert.equal(no.statusCode, 409);
  assert.match(no.body, /payee_not_ready/);
  assert.match((await ctx.app.inject(who.Ana.link.replace('http://localhost:4999', ''))).body, /Continue with Stripe/);
  assert.match(await ready('Ana'), /You are ready/);
  assert.match(await ready('Ben'), /You are ready/);
  assert.equal((await ctx.app.inject(`/remix/payee/${who.Ana.id}?t=wrong`)).statusCode, 404);
});

test('an agent can ask to open a sale, but only the passkey opens it', async () => {
  const asked = await v1(ctx, 'POST', '/v1/remixes', { slug: 'asked', price_cents: 10_000, sheet: SHEET, payees: { film: 'owner', comic: who.Ben.id, ana: who.Ana.id } });
  assert.equal(asked.status, 'approval_required');
  assert.equal(asked.approval!.tier, 'passkey');
  assert.match(asked.approval!.effect, /\$80\.00 to you .*\$16\.00 to Ben .*\$4\.00 to Ana/);
  assert.equal((await ctx.app.inject('/remix/asked')).statusCode, 404);
  assert.equal((await v1(ctx, 'POST', '/v1/remix-creators', { name: 'Eve', email: 'e@example.test', country: 'us' })).statusCode, 403);
});

test('one sale pays the remixer, the creator before them, and the creator before that', async () => {
  assert.equal((await open('film')).statusCode, 200);
  const page = (await ctx.app.inject('/remix/film')).body;
  for (const t of ['$80.00', '$16.00', '$4.00', 'Made from Night Ferry, the comic']) assert.ok(page.includes(t), t);
  const receipt = await buy('film');
  const [s] = await sales('film');
  // $100 less Stripe's $3.20, then 80%, 16% and 4%.
  assert.deepEqual(paidOut(s), [[7744, 'kept'], [1549, 'sent'], [387, 'sent']]);
  assert.equal(7744 + 1549 + 387 + s.fee_cents, 10_000);
  assert.deepEqual([...fake.state.transfers.values()].map((t) => t.amount), [1549, 387]);
  const got = (await ctx.app.inject(receipt)).body;
  for (const t of ['Thank you', 'https://example.com/film', '$77.44', '$15.49', '$3.87']) assert.ok(got.includes(t), t);
  assert.equal((await ctx.app.inject(receipt.replace(/t=.*/, 't=wrong'))).statusCode, 404);
});

test('hearing twice that it was paid pays nobody twice', async () => {
  const { applyRemixEvent } = await import('../src/remixes');
  const { railByName } = await import('../src/rails');
  const s = [...fake.state.sessions.values()].at(-1)!;
  const before = fake.state.transfers.size;
  const event = { type: 'checkout.session.completed', data: { object: s } } as never;
  await Promise.all([1, 2, 3].map(() => applyRemixEvent(railByName('stripe') as never, event)));
  assert.equal(fake.state.transfers.size, before);
});

test('a payout that fails waits, the others go through, and trying again pays it once', async () => {
  await failNext('/transfers');
  await buy('film');
  const at = async () => paidOut((await sales('film')).at(-1));
  assert.deepEqual(await at(), [[7744, 'kept'], [1549, 'failed'], [387, 'sent']]);
  const before = fake.state.transfers.size;
  assert.deepEqual(JSON.parse((await maintainer(ctx, 'POST', '/v1/remix-payouts/retry')).body), { tried: 1, left: 0 });
  assert.deepEqual(await at(), [[7744, 'kept'], [1549, 'sent'], [387, 'sent']]);
  assert.equal(fake.state.transfers.size, before + 1);
});

test('a transfer that was made but never written down is found, not made again', async () => {
  const { db } = await import('../src/db');
  db.prepare("UPDATE remix_payouts SET status = 'waiting', transfer_ref = NULL WHERE rowid = (SELECT MAX(rowid) FROM remix_payouts)").run();
  await fetch(`${fake.baseUrl}/_dev/forget-idempotency`, { method: 'POST' }); // more than a day later
  const before = fake.state.transfers.size;
  await maintainer(ctx, 'POST', '/v1/remix-payouts/retry');
  assert.equal(fake.state.transfers.size, before);
  assert.equal((await sales('film')).at(-1).payouts.at(-1).status, 'sent');
});

test('giving a part back takes the same part from everyone, and giving it all back takes the rest', async () => {
  const receipt = await buy('film');
  const mine = () => [...fake.state.transfers.values()].slice(-2).map((t) => t.amount_reversed);
  await refund({ amount: '5000' });
  assert.deepEqual(mine(), [774, 193]);
  await failNext('/reversals');
  await refund();
  assert.deepEqual(mine(), [774, 387], 'one could not be taken back yet');
  assert.match((await sales('film')).at(-1).payouts[1].error, /Not taken back yet/);
  await maintainer(ctx, 'POST', '/v1/remix-payouts/retry');
  assert.deepEqual(mine(), [1549, 387]);
  assert.equal((await sales('film')).at(-1).status, 'refunded');
  assert.match((await ctx.app.inject(receipt)).body, /Your money was given back/);
});

test('a dispute takes the parts back, and winning it pays them again', async () => {
  const { applyRemixEvent } = await import('../src/remixes');
  const { railByName } = await import('../src/rails');
  await buy('film');
  const pi = [...fake.state.payment_intents.values()].at(-1)!;
  const say = (type: string, status: string) => applyRemixEvent(railByName('stripe') as never, { type, data: { object: { payment_intent: pi.id, status } } } as never);
  await say('charge.dispute.created', 'needs_response');
  assert.deepEqual(paidOut((await sales('film')).at(-1)), [[7744, 'kept'], [1549, 'taken_back'], [387, 'taken_back']]);
  await say('charge.dispute.closed', 'won');
  await say('charge.dispute.closed', 'won');
  assert.deepEqual(paidOut((await sales('film')).at(-1)), [[7744, 'kept'], [1549, 'sent'], [387, 'sent']]);
  const left = [...fake.state.transfers.values()].filter((t) => t.transfer_group === pi.transfer_group).map((t) => Number(t.amount) - Number(t.amount_reversed));
  assert.deepEqual(left, [0, 0, 1549, 387]);
});

test('a bank that only asks about a payment takes nothing from anyone, until it takes the money', async () => {
  const { applyRemixEvent } = await import('../src/remixes');
  const { railByName } = await import('../src/rails');
  await buy('film');
  const pi = [...fake.state.payment_intents.values()].at(-1)!;
  const say = (type: string, status: string) => applyRemixEvent(railByName('stripe') as never, { type, data: { object: { payment_intent: pi.id, status } } } as never);
  await say('charge.dispute.created', 'warning_needs_response');
  await say('charge.dispute.closed', 'warning_closed');
  assert.deepEqual(paidOut((await sales('film')).at(-1)), [[7744, 'kept'], [1549, 'sent'], [387, 'sent']]);
  await say('charge.dispute.funds_withdrawn', 'needs_response');
  assert.deepEqual(paidOut((await sales('film')).at(-1)), [[7744, 'kept'], [1549, 'taken_back'], [387, 'taken_back']]);
});

test('a refund also takes back a transfer whose answer never came', async () => {
  const { db } = await import('../src/db');
  await buy('film');
  db.prepare("UPDATE remix_payouts SET status = 'failed', transfer_ref = NULL, error = 'lost' WHERE rowid = (SELECT MAX(rowid) FROM remix_payouts)").run();
  await refund();
  assert.deepEqual([...fake.state.transfers.values()].slice(-2).map((t) => t.amount_reversed), [1549, 387]);
});

test('once the trouble with an account is solved, the next try goes through', async () => {
  const ben = [...fake.state.accounts.values()].find((a) => a.display_name === 'Ben') as any;
  const transfers = ben.configuration.recipient.capabilities.stripe_balance.stripe_transfers;
  transfers.status = 'restricted';
  await buy('film');
  assert.equal((await sales('film')).at(-1).payouts[1].status, 'failed');
  transfers.status = 'active';
  assert.deepEqual(JSON.parse((await maintainer(ctx, 'POST', '/v1/remix-payouts/retry')).body), { tried: 1, left: 0 });
});

test('a part too small for a cent of the full price still needs somebody to pay', async () => {
  const sheet = structuredClone(SHEET);
  sheet.works[0].share = 0.5;
  sheet.works[1].share = 0.5;
  assert.match((await open('tiny', { price_cents: 100, sheet, payees: { film: 'owner', comic: 'owner' } })).body, /payee_missing/);
});

test('a key that may not pay creators says so, and is no crash', async () => {
  const { railByName, registerRail } = await import('../src/rails');
  const rail = railByName('stripe') as any;
  const refuse = async () => { throw Object.assign(new Error('The provided key does not have the required permissions.'), { type: 'StripePermissionError', statusCode: 403 }); };
  registerRail({ ...rail, configured: () => true, livemode: false, connect: { ...rail.connect, payeeReady: refuse, onboardingUrl: refuse } });
  try {
    for (const res of [await ctx.app.inject(who.Ana.link.replace('http://localhost:4999', '')), await form(`/remix/payee/${who.Ana.id}`, { t: new URL(who.Ana.link).searchParams.get('t')! })]) {
      assert.equal(res.statusCode, 503);
      assert.match(res.body, /not allowed to pay creators/);
    }
  } finally {
    registerRail(rail);
  }
});

test('a closed sale sells nothing', async () => {
  assert.equal((await maintainer(ctx, 'POST', '/v1/remixes/film/close')).statusCode, 200);
  assert.equal((await form('/remix/film/buy', {})).statusCode, 409);
  assert.match((await ctx.app.inject('/remix/film')).body, /no longer for sale/);
});

test('a live key is refused everywhere: no real money can be taken', async () => {
  assert.equal((await open('live')).statusCode, 200);
  const { createStripeRail, registerRail } = await import('../src/rails');
  const before = fake.log.length;
  registerRail(createStripeRail({ secretKey: 'sk_live_made_up', webhookSecret: 'whsec_x', api: { host: '127.0.0.1', port: fake.port, protocol: 'http' } }));
  assert.equal((await form('/remix/live/buy', {})).statusCode, 403);
  assert.equal((await form(`/remix/payee/${who.Ana.id}`, { t: new URL(who.Ana.link).searchParams.get('t')! })).statusCode, 403);
  const no = await v1(ctx, 'POST', '/v1/remixes', { slug: 'live-2', price_cents: 10_000, sheet: SHEET, payees: { film: 'owner', comic: who.Ben.id, ana: who.Ana.id } });
  assert.equal(no.error, 'remix_sales_are_test_only');
  assert.equal(fake.log.length, before, 'Stripe was not asked for anything');
});
