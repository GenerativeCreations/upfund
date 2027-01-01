import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT, approve, attachFakeStripe, body, createTestApp, maintainer, pricedItem, PROJECT_SLUG, v1, type TestApp } from './helpers';
import type { FakeStripe } from '../src/dev/fake-stripe';

// Company promises against the fake Stripe: real Stripe SDK calls, real signed webhooks. A company
// promises to pay by invoice if an item ships; the maintainer accepts it (passkey); the invoice is
// made only after the ship's undo window; "funded by" shows only once it is paid. Tests run in order.
let ctx: TestApp;
let fake: FakeStripe;
before(async () => {
  // A one-hour undo window, so "nothing happens inside the window" is tested for real.
  ctx = await createTestApp({ funding: { shipUndoMinutes: 60 } }); // company pledges start OFF (the default)
  fake = await attachFakeStripe(ctx);
});
after(async () => {
  await fake.close();
  await ctx.close();
});

const DAY = 86_400_000;
const owner = (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => maintainer(ctx, method, url, payload, 'owner');
const pub = (method: 'GET' | 'POST', url: string, payload?: object) => ctx.app.inject({ method, url, payload, remoteAddress: `10.9.0.${++ips}` });
let ips = 0;

// Sentinels: none of these may ever appear on a public page or in an agent's answer.
const SECRET = { name: 'Sentinel Widgets Ltd', email: 'ap-sentinel@example.test', po: 'PO-SENTINEL-7781', tax: 'DE123456788', ref: 'REF-SENTINEL' };
const PUBLIC_NAME = 'Sentinel Widgets';

type Item = { id: string; pledged_cents: number; collected_cents: number; promised_cents: number; invoiced_cents: number; funded_by: string[]; status: string };
const onBoard = async (id: string) => body<{ features: Item[] }>(await pub('GET', `/api/projects/${PROJECT_SLUG}`)).features.find((f) => f.id === id)!;
const pledge = async (id: string) => {
  const { db } = await import('../src/db');
  return db.prepare('SELECT * FROM pledges WHERE id = ?').get(id) as Record<string, string | number | null>;
};
const invoicesFor = (pledgeId: string) => [...fake.state.invoices.values()].filter((i) => (i.metadata as Record<string, string>)?.pledge_id === pledgeId);

async function promise(featureId: string, o: { cents?: number; recognize?: boolean } = {}) {
  const res = await pub('POST', `/api/features/${featureId}/company-pledge`, {
    amount_cents: o.cents ?? 50_000,
    name: SECRET.name,
    email: SECRET.email,
    po_number: SECRET.po,
    reference: SECRET.ref,
    country: 'de',
    tax_type: 'eu_vat',
    tax_value: SECRET.tax,
    recognize: o.recognize ?? true,
    recognition: 'Sentinel Widgets Ltd (please)',
  });
  assert.equal(res.statusCode, 200, res.body);
  const b = body<{ pledge_id: string; manage_url: string }>(res);
  return { id: b.pledge_id, token: new URL(b.manage_url).searchParams.get('t')! };
}

let item = '';
let first = { id: '', token: '' };

test('company pledges are off until the maintainer turns them on in Funding, with the passkey', async () => {
  const id = await pricedItem(ctx, 'Off by default', 1000);
  const off = await pub('POST', `/api/features/${id}/company-pledge`, { amount_cents: 30_000, name: 'X', email: 'x@example.test' });
  assert.equal(off.statusCode, 409, off.body);
  assert.equal(body<{ error: string }>(off).error, 'company_pledges_off');
  assert.ok(!(await pub('GET', `/r/${id}`)).body.includes('company-pledge'), 'no company form while off');
  const revision = (await v1(ctx, 'GET', `/v1/projects/${PROJECT_SLUG}/config`)).result.revision;
  const on = await v1(ctx, 'POST', `/v1/projects/${PROJECT_SLUG}/config/funding`, { revision, changes: { companyPledges: true } });
  assert.equal(on.approval?.tier, 'passkey', JSON.stringify(on));
  assert.equal((await approve(ctx, on.approval!.id)).status, 'done');
  assert.ok((await pub('GET', `/r/${id}`)).body.includes('company-pledge'));
});

test('the amount must be one whole number of cents, and a tax ID must have its type’s shape', async () => {
  const id = await pricedItem(ctx, 'Shapes', 1000);
  for (const amount_cents of [[30_000], '30000', 30_000.5]) {
    const r = await pub('POST', `/api/features/${id}/company-pledge`, { amount_cents, name: 'X', email: 'x@example.test' });
    assert.equal(body<{ error: string }>(r).error, 'amount_cents_integer', JSON.stringify(amount_cents));
  }
  const bad = await pub('POST', `/api/features/${id}/company-pledge`, { amount_cents: 30_000, name: 'X', email: 'x@example.test', tax_type: 'eu_vat', tax_value: 'DE12' });
  assert.equal(body<{ error: string }>(bad).error, 'tax_id_format');
  const ok = await pub('POST', `/api/features/${id}/company-pledge`, { amount_cents: 30_000, name: 'X', email: 'x@example.test', tax_type: 'us_ein', tax_value: '123456789' });
  assert.equal(ok.statusCode, 200, ok.body);
  const { db } = await import('../src/db');
  assert.equal((db.prepare('SELECT tax_id_value AS v FROM billing_details WHERE pledge_id = ?').get(body<{ pledge_id: string }>(ok).pledge_id) as { v: string }).v, '12-3456789', 'written as Stripe writes it');
});

test('a company promise is recorded, but shows nowhere until the maintainer accepts it', async () => {
  item = await pricedItem(ctx, 'Company feature', 2000);
  first = await promise(item);
  const p = await pledge(first.id);
  assert.equal(p.status, 'promised');
  assert.equal(p.collect_by, 'invoice');
  assert.equal(p.accepted_at, null);
  assert.equal(p.payment_method_ref, null, 'no card, nothing saved at the provider');
  const f = await onBoard(item);
  assert.equal(f.promised_cents, 0, 'not shown before acceptance');
  assert.equal(f.pledged_cents, 0);
  assert.equal(fake.state.customers.size, 0, 'nothing at the provider yet');
});

test('amounts outside the company bounds and unknown tax types are refused', async () => {
  const low = await pub('POST', `/api/features/${item}/company-pledge`, { amount_cents: 24_900, name: 'X', email: 'x@example.test' });
  assert.equal(low.statusCode, 400);
  assert.equal(body<{ error: string; min_cents: number }>(low).min_cents, 25_000);
  const high = await pub('POST', `/api/features/${item}/company-pledge`, { amount_cents: 2_500_100, name: 'X', email: 'x@example.test' });
  assert.equal(high.statusCode, 400);
  const tax = await pub('POST', `/api/features/${item}/company-pledge`, { amount_cents: 30_000, name: 'X', email: 'x@example.test', tax_type: 'xx_vat', tax_value: '1' });
  assert.equal(body<{ error: string }>(tax).error, 'tax_id_type_unknown');
});

test('the agent can propose acceptance but never decide it, never read billing details, and never sees them in an approval', async () => {
  const proposed = await v1(ctx, 'POST', `/v1/pledges/${first.id}/accept-company`, { recognition: PUBLIC_NAME });
  assert.equal(proposed.statusCode, 202, JSON.stringify(proposed));
  assert.equal(proposed.approval!.tier, 'passkey');
  const asJson = JSON.stringify(proposed);
  for (const s of Object.values(SECRET)) assert.ok(!asJson.includes(s), `the proposal leaks ${s}`);
  const read = await v1(ctx, 'GET', `/v1/approvals/${proposed.approval!.id}`);
  for (const s of Object.values(SECRET)) assert.ok(!JSON.stringify(read).includes(s), `approvals.get leaks ${s}`);
  const list = await v1(ctx, 'GET', `/v1/projects/${PROJECT_SLUG}/company-promises`);
  assert.ok(list.statusCode === 403 || list.statusCode === 404, `an agent read the company list: ${list.statusCode}`);
  // The maintainer's passkey decides it.
  const done = await approve(ctx, proposed.approval!.id);
  assert.equal(done.status, 'done', JSON.stringify(done));
  const p = await pledge(first.id);
  assert.ok(p.accepted_at, 'accepted');
});

test('accepted: the board shows "promised, not yet paid" on its own line, and the bar and pledged total are unchanged', async () => {
  const f = await onBoard(item);
  assert.equal(f.promised_cents, 50_000);
  assert.equal(f.pledged_cents, 0, 'a promise is never pledged money');
  assert.equal(f.collected_cents, 0);
  assert.deepEqual(f.funded_by, [], 'no "funded by" before payment');
  const html = (await pub('GET', `/r/${item}`)).body;
  assert.match(html, /\+ \$500 promised by 1 company, invoiced only if it ships \(not yet paid\)/);
  assert.match(html, /<progress class="bar" max="200000" value="0">/, 'the bar counts real money only');
  assert.ok(!html.includes(PUBLIC_NAME), 'no name before payment');
});

test('an unaccepted promise is released at ship; inside the undo window nothing is invoiced; the window closes and exactly one invoice goes out', async () => {
  const stray = await promise(item, { recognize: false }); // never accepted
  const ship = await maintainer(ctx, 'POST', `/v1/items/${item}/ship`, { url: 'https://example.com/releases/1' });
  assert.equal(ship.statusCode, 200, ship.body);
  assert.equal((await pledge(first.id)).status, 'promised', 'inside the window: still a promise');
  assert.equal(invoicesFor(first.id).length, 0, 'nothing invoiced inside the undo window');
  assert.equal(fake.state.customers.size, 0);
  // A sweep still inside the window changes nothing.
  await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 30 * 60_000).toISOString() });
  assert.equal(invoicesFor(first.id).length, 0);
  // The window closes.
  await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 2 * 3_600_000).toISOString() });
  await fake.idle();
  const p = await pledge(first.id);
  assert.equal(p.status, 'invoiced');
  const inv = invoicesFor(first.id);
  assert.equal(inv.length, 1, 'exactly one invoice');
  assert.equal(inv[0].collection_method, 'send_invoice');
  assert.equal(Number(inv[0].days_until_due), 30);
  assert.equal(Number(inv[0].amount_due), 50_000);
  assert.deepEqual(inv[0].custom_fields, [{ name: 'PO number', value: SECRET.po }, { name: 'Reference', value: SECRET.ref }]);
  const cus = fake.state.customers.get(String(inv[0].customer))!;
  assert.equal(cus.name, SECRET.name);
  assert.deepEqual(cus.tax_ids, [{ type: 'eu_vat', value: SECRET.tax }]);
  assert.equal(p.pay_link_ref, inv[0].id, 'keyed on the invoice id');
  const s = await pledge(stray.id);
  assert.equal(s.status, 'released');
  assert.equal(s.last_error, 'not_accepted_by_maintainer');
  assert.equal(invoicesFor(stray.id).length, 0);
  // Sweeping again never makes a second invoice.
  await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 3 * 3_600_000).toISOString() });
  assert.equal(invoicesFor(first.id).length, 1);
  const f = await onBoard(item);
  assert.equal(f.invoiced_cents, 50_000);
  assert.equal(f.promised_cents, 0);
});

test('paid: collected, and only now does "Funded by" appear (the maintainer’s approved words)', async () => {
  const inv = invoicesFor(first.id)[0];
  assert.ok(!(await pub('GET', `/r/${item}`)).body.includes(PUBLIC_NAME));
  const res = await fetch(`${fake.baseUrl}/invoice/${inv.id}/pay`, { method: 'POST' });
  assert.equal(res.status, 200);
  await fake.idle();
  const p = await pledge(first.id);
  assert.equal(p.status, 'collected');
  const f = await onBoard(item);
  assert.equal(f.collected_cents, 50_000);
  assert.deepEqual(f.funded_by, [PUBLIC_NAME]);
  assert.match((await pub('GET', `/r/${item}`)).body, /Paid for by Sentinel Widgets</);
});

test('the company’s private details never reach a public page or an agent', async () => {
  const surfaces = [
    (await pub('GET', `/api/projects/${PROJECT_SLUG}`)).body,
    (await pub('GET', `/p/${PROJECT_SLUG}`)).body,
    (await pub('GET', `/r/${item}`)).body,
    (await pub('GET', `/api/pledges/${first.id}`)).body,
  ];
  // What an agent can read about the item and the project's decisions (each must answer, or the check proves nothing).
  for (const url of [`/v1/items/${item}`, `/v1/projects/${PROJECT_SLUG}/decisions`, `/v1/items?q=Company`]) {
    const r = await v1(ctx, 'GET', url);
    assert.equal(r.statusCode, 200, `${url}: ${JSON.stringify(r)}`);
    surfaces.push(JSON.stringify(r));
  }
  for (const text of surfaces) for (const s of Object.values(SECRET)) assert.ok(!text.includes(s), `leaked ${s}`);
  // The owner does see them.
  const mine = await owner('GET', `/v1/projects/${PROJECT_SLUG}/company-promises`);
  assert.equal(mine.statusCode, 200, mine.body);
  assert.ok(mine.body.includes(SECRET.po));
});

test('decline releases a promise and nothing is ever invoiced', async () => {
  const id = await pricedItem(ctx, 'Declined feature', 1000);
  const p = await promise(id);
  assert.equal((await maintainer(ctx, 'POST', `/v1/pledges/${p.id}/accept-company`, {})).statusCode, 200);
  const res = await maintainer(ctx, 'POST', `/v1/items/${id}/decline`, { reason: 'Out of scope' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((await pledge(p.id)).status, 'released');
  assert.equal(invoicesFor(p.id).length, 0);
  assert.equal((await onBoard(id)).promised_cents, 0);
});

test('expiry releases a promise and nothing is ever invoiced', async () => {
  const id = await pricedItem(ctx, 'Expiring feature', 1000, 14);
  const p = await promise(id);
  assert.equal((await maintainer(ctx, 'POST', `/v1/pledges/${p.id}/accept-company`, {})).statusCode, 200);
  await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 15 * DAY).toISOString() });
  assert.equal((await pledge(p.id)).status, 'released');
  assert.equal(invoicesFor(p.id).length, 0);
});

test('an undone ship invoices nobody; the promise stays, and the next ship invoices it once', async () => {
  const id = await pricedItem(ctx, 'Undone feature', 1000);
  const p = await promise(id);
  assert.equal((await maintainer(ctx, 'POST', `/v1/pledges/${p.id}/accept-company`, {})).statusCode, 200);
  assert.equal((await maintainer(ctx, 'POST', `/v1/items/${id}/ship`, { url: 'https://example.com/releases/2' })).statusCode, 200);
  const undo = await v1(ctx, 'POST', `/v1/items/${id}/undo-ship`, {});
  assert.equal(undo.status, 'done', JSON.stringify(undo));
  await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 2 * 3_600_000).toISOString() });
  assert.equal((await pledge(p.id)).status, 'promised');
  assert.equal(invoicesFor(p.id).length, 0);
  assert.equal((await maintainer(ctx, 'POST', `/v1/items/${id}/ship`, { url: 'https://example.com/releases/2b' })).statusCode, 200);
  for (const hours of [2, 3, 4]) await owner('POST', '/v1/sweep', { now: new Date(Date.now() + hours * 3_600_000).toISOString() });
  assert.equal((await pledge(p.id)).status, 'invoiced');
  assert.equal(invoicesFor(p.id).length, 1);
});

test('an invoice never paid shows as unpaid after due + grace, stays open, and a late payment is still collected', async () => {
  const id = await pricedItem(ctx, 'Unpaid feature', 1000);
  const p = await promise(id, { recognize: false });
  assert.equal((await maintainer(ctx, 'POST', `/v1/pledges/${p.id}/accept-company`, {})).statusCode, 200);
  assert.equal((await maintainer(ctx, 'POST', `/v1/items/${id}/ship`, { url: 'https://example.com/releases/3' })).statusCode, 200);
  await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 2 * 3_600_000).toISOString() });
  assert.equal((await pledge(p.id)).status, 'invoiced');
  // Past due (30 days) but inside the grace (30 more): still invoiced.
  await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 45 * DAY).toISOString() });
  assert.equal((await pledge(p.id)).status, 'invoiced');
  await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 61 * DAY).toISOString() });
  const after = await pledge(p.id);
  assert.equal(after.status, 'unpaid');
  assert.equal(after.last_error, 'invoice_overdue');
  const inv = invoicesFor(p.id);
  assert.equal(inv.length, 1);
  assert.equal(inv[0].status, 'open', 'Upfund never voids it: it can still be paid');
  await fetch(`${fake.baseUrl}/invoice/${inv[0].id}/pay`, { method: 'POST' });
  await fake.idle();
  assert.equal((await pledge(p.id)).status, 'collected', 'a late payment is collected');
});

test('an invoice the maintainer voids in Stripe ends the promise unpaid', async () => {
  const id = await pricedItem(ctx, 'Voided feature', 1000);
  const p = await promise(id, { recognize: false });
  assert.equal((await maintainer(ctx, 'POST', `/v1/pledges/${p.id}/accept-company`, {})).statusCode, 200);
  assert.equal((await maintainer(ctx, 'POST', `/v1/items/${id}/ship`, { url: 'https://example.com/releases/4' })).statusCode, 200);
  await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 2 * 3_600_000).toISOString() });
  const inv = invoicesFor(p.id)[0];
  const stripe = new (await import('stripe')).default('sk_test_fixture', { host: '127.0.0.1', port: fake.port, protocol: 'http' });
  await stripe.invoices.voidInvoice(inv.id);
  await fake.idle();
  const after = await pledge(p.id);
  assert.equal(after.status, 'unpaid');
  assert.equal(after.last_error, 'invoice_voided');
});

test('a company withdraws its own promise before the ship (manage link); the agent token cannot', async () => {
  const id = await pricedItem(ctx, 'Withdrawn feature', 1000);
  const p = await promise(id);
  for (const payload of [{ token: 'nope' }, { token: AGENT.authorization.replace('Bearer ', '') }, {}]) {
    const bad = await ctx.app.inject({ method: 'POST', url: `/api/pledges/${p.id}/cancel`, payload, headers: AGENT });
    assert.equal(bad.statusCode, 404, JSON.stringify(payload));
  }
  assert.equal((await pledge(p.id)).status, 'promised');
  const ok = await ctx.app.inject({ method: 'POST', url: `/api/pledges/${p.id}/cancel`, payload: { token: p.token } });
  assert.equal(body<{ result: string }>(ok).result, 'released');
  assert.equal((await pledge(p.id)).status, 'released');
});
