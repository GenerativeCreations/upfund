import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { body, createTestApp, maintainer, pricedItem, PROJECT_SLUG, type TestApp } from './helpers';
import { FAKE_PAYPAL_WEBHOOK_ID, startFakePaypal, type FakePaypal } from './fake-paypal';

// The PayPal rail end to end over HTTP: the real rail code, the real webhook route, against a
// local fake of PayPal's vault/orders/invoicing APIs. (Not PayPal's sandbox: see README.)
let ctx: TestApp;
let pp: FakePaypal;
before(async () => {
  ctx = await createTestApp();
  pp = await startFakePaypal(async (payload, headers) => {
    const res = await ctx.app.inject({ method: 'POST', url: '/api/webhooks/paypal', headers, payload });
    return res.statusCode;
  });
  const { createPaypalRail } = await import('../src/rails');
  const { registerRail } = await import('../src/rails');
  registerRail(createPaypalRail({ clientId: 'fake', secret: 'fake', webhookId: FAKE_PAYPAL_WEBHOOK_ID, env: 'sandbox', apiBase: pp.baseUrl }));
});
after(async () => {
  await pp.close();
  await ctx.close();
});

const admin = (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => maintainer(ctx, method, url, payload);
const owner = (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => maintainer(ctx, method, url, payload, 'owner');
const row = async (id: string) => {
  const { db } = await import('../src/db');
  return db.prepare('SELECT * FROM pledges WHERE id = ?').get(id) as Record<string, string | number | null>;
};
const board = async (id: string) =>
  body<{ features: { id: string; pledged_cents: number; collected_cents: number; status: string }[] }>(
    await ctx.app.inject({ method: 'GET', url: `/api/projects/${PROJECT_SLUG}` }),
  ).features.find((f) => f.id === id)!;

let ip = 0;
async function pledge(featureId: string, cents: number) {
  const res = await ctx.app.inject({
    method: 'POST',
    url: `/api/features/${featureId}/pledge`,
    payload: { amount_cents: cents, rail: 'paypal' },
    remoteAddress: `10.9.0.${++ip}`,
  });
  assert.equal(res.statusCode, 200, res.body);
  const b = body<{ pledge_id: string; checkout_url: string; manage_url: string }>(res);
  assert.match(b.checkout_url, /\/approve\?token=ST-/);
  return { id: b.pledge_id, approve: b.checkout_url, token: new URL(b.manage_url).searchParams.get('t')! };
}
/** The payer approves on PayPal. Returns where PayPal sends the browser back to (not followed). */
async function approve(url: string, behavior: 'ok' | 'decline' = 'ok', email = 'payer@example.test') {
  const res = await fetch(`${url}&behavior=${behavior}&email=${encodeURIComponent(email)}`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  return res.headers.get('location')!;
}

let feature = '';
let a = { id: '', approve: '', token: '' };
let b = { id: '', approve: '', token: '' };

test('health lists the PayPal rail in sandbox (test) mode', async () => {
  const h = body<{ pledges: { rails: { name: string; test_mode: boolean }[] } }>(await ctx.app.inject({ method: 'GET', url: '/api/health' }));
  assert.deepEqual(h.pledges.rails.map((r) => [r.name, r.test_mode]), [['paypal', true]]);
});

test('a PayPal pledge saves the account via the vault; the return page asks PayPal, not the browser', async () => {
  feature = await pricedItem(ctx, 'PayPal-funded', 30);
  a = await pledge(feature, 1500);
  const st = pp.setupTokens.get(String((await row(a.id)).checkout_ref))!;
  const src = (st.payment_source as { paypal: Record<string, unknown> }).paypal;
  assert.equal(src.usage_type, 'MERCHANT');
  assert.equal(src.usage_pattern, 'DEFERRED');
  assert.ok(String(src.description).length <= 128);

  // Someone opens the return URL without approving: PayPal says "not approved", nothing changes.
  const forged = await ctx.app.inject({ method: 'GET', url: `/pledge/paypal-return?pledge=${a.id}&t=${a.token}` });
  assert.equal(forged.statusCode, 302);
  assert.equal((await row(a.id)).status, 'pending');

  const back = await approve(a.approve, 'ok', 'a@example.test');
  assert.match(back, /\/pledge\/paypal-return\?pledge=/);
  const ret = await ctx.app.inject({ method: 'GET', url: back.replace(/^https?:\/\/[^/]+/, '') });
  assert.equal(ret.statusCode, 302);
  assert.match(String(ret.headers.location), /\/pledge\/done\?pledge=/);
  await pp.idle();
  const r = await row(a.id);
  assert.equal(r.status, 'active');
  assert.match(String(r.payment_method_ref), /^PT-/);
  assert.equal(r.email, 'a@example.test');
  assert.equal((await board(feature)).pledged_cents, 1500);
});

test('approved on PayPal but the tab closed before returning: the sweep asks PayPal and records it', async () => {
  b = await pledge(feature, 700);
  await approve(b.approve, 'decline', 'b@example.test'); // this account will decline when charged
  assert.equal((await row(b.id)).status, 'pending');
  const swept = body<{ confirmed: number }>(await owner('POST', '/v1/sweep', {}));
  assert.equal(swept.confirmed, 1);
  await pp.idle();
  assert.equal((await row(b.id)).status, 'active');
  assert.equal((await board(feature)).pledged_cents, 2200);
});

test('a forged PayPal webhook is rejected', async () => {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/webhooks/paypal',
    headers: {
      'content-type': 'application/json',
      'paypal-transmission-id': 'T1',
      'paypal-transmission-sig': 'nope',
      'paypal-cert-url': 'https://api.sandbox.paypal.com/x',
      'paypal-auth-algo': 'SHA256withRSA',
      'paypal-transmission-time': new Date().toISOString(),
    },
    payload: { id: 'WH-EVIL', event_type: 'PAYMENT.CAPTURE.COMPLETED', resource: { id: 'CAP-EVIL', custom_id: a.id } },
  });
  assert.equal(res.statusCode, 400);
  assert.equal((await row(a.id)).status, 'active');
});

test('shipping charges each vaulted account once (merchant-initiated); a decline gets a PayPal invoice', async () => {
  const res = await admin('POST', `/v1/items/${feature}/ship`, { url: 'https://example.com/paypal-release' });
  assert.equal(res.statusCode, 200, res.body);
  await pp.idle();
  const ra = await row(a.id);
  assert.equal(ra.status, 'collected', 'collected once PayPal’s capture webhook arrived');
  assert.match(String(ra.payment_ref), /^CAP-/);
  const order = [...pp.orders.values()][0];
  assert.deepEqual(order.stored_credential, { payment_initiator: 'MERCHANT', usage_pattern: 'DEFERRED', usage: 'SUBSEQUENT' });
  const unit = (order.purchase_units as { invoice_id: string; custom_id: string; amount: { value: string } }[])[0];
  assert.equal(unit.custom_id, a.id);
  assert.equal(unit.invoice_id, `upfund-${a.id}`);
  assert.equal(unit.amount.value, '15.00');

  const rb = await row(b.id);
  assert.equal(rb.status, 'action_required');
  assert.equal(rb.last_error, 'instrument_declined');
  const inv = pp.invoices.get(String(rb.pay_link_ref))!;
  assert.equal(inv.status, 'SENT');
  assert.equal((inv.detail as { reference: string }).reference, b.id);
  assert.equal((inv.primary_recipients as { billing_info: { email_address: string } }[])[0].billing_info.email_address, 'b@example.test');
});

test('a retried charge never makes a second payment (request id, then invoice id)', async () => {
  const { railByName } = await import('../src/rails');
  const rail = railByName('paypal')!;
  const ra = await row(a.id);
  const params = {
    pledgeId: a.id,
    amountCents: 1500,
    customerRef: String(ra.customer_ref),
    paymentMethodRef: String(ra.payment_method_ref),
    email: null,
    description: 'retry',
  };
  const orders = pp.orders.size;
  // Same PayPal-Request-Id: PayPal answers with the original order.
  const again = await rail.collect.charge(params);
  assert.deepEqual(again, { ok: true, paymentRef: String(ra.payment_ref), settled: true });
  assert.equal(pp.orders.size, orders);
  // Long after PayPal forgot the request id: the invoice id still blocks a second payment.
  const res = await fetch(`${pp.baseUrl}/v2/checkout/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'paypal-request-id': 'a-new-request-id' },
    body: JSON.stringify({
      intent: 'CAPTURE',
      purchase_units: [{ custom_id: a.id, invoice_id: `upfund-${a.id}`, amount: { currency_code: 'USD', value: '15.00' } }],
      payment_source: { paypal: { vault_id: params.paymentMethodRef } },
    }),
  });
  assert.equal(res.status, 422);
  assert.equal(((await res.json()) as { details: { issue: string }[] }).details[0].issue, 'DUPLICATE_INVOICE_ID');
  assert.equal(pp.orders.size, orders);
  // And once collected, the vaulted account was deleted: nothing can charge it again.
  assert.equal(pp.paymentTokens.get(params.paymentMethodRef)!.deleted, true);
});

test('paying the PayPal invoice collects the pledge', async () => {
  const rb = await row(b.id);
  const res = await fetch(`${pp.baseUrl}/invoice/${rb.pay_link_ref}`, { method: 'POST' });
  assert.equal(res.status, 200);
  await pp.idle();
  const after = await row(b.id);
  assert.equal(after.status, 'collected');
  assert.match(String(after.payment_ref), /^PAYID-/);
  const f = await board(feature);
  assert.equal(f.collected_cents, 2200);
  assert.equal(f.pledged_cents, 0);
});

test('declining releases PayPal pledges: the vaulted account is deleted, nothing charged', async () => {
  const g = await pricedItem(ctx, 'PayPal declined', 30);
  const c = await pledge(g, 900);
  const back = await approve(c.approve);
  await ctx.app.inject({ method: 'GET', url: back.replace(/^https?:\/\/[^/]+/, '') });
  await pp.idle();
  const token = String((await row(c.id)).payment_method_ref);
  const orders = pp.orders.size;
  await admin('POST', `/v1/items/${g}/decline`, { reason: 'not now' });
  assert.equal((await row(c.id)).status, 'released');
  assert.equal(pp.paymentTokens.get(token)!.deleted, true);
  assert.equal(pp.orders.size, orders);
});

test('one person with two pledges: releasing the first never deletes the account the second one needs', async () => {
  const [x, y] = [await pricedItem(ctx, 'PayPal twice, declined', 30), await pricedItem(ctx, 'PayPal twice, shipped', 30)];
  const saved = [];
  for (const g of [x, y]) {
    const p = await pledge(g, 900);
    const back = await approve(p.approve, 'ok', 'twice@example.test');
    await ctx.app.inject({ method: 'GET', url: back.replace(/^https?:\/\/[^/]+/, '') });
    saved.push(p);
  }
  await pp.idle();
  await admin('POST', `/v1/items/${x}/decline`, { reason: 'not now' });
  await admin('POST', `/v1/items/${y}/ship`, { url: 'https://example.com/twice' });
  await pp.idle();
  assert.equal((await row(saved[0].id)).status, 'released');
  assert.equal((await row(saved[1].id)).status, 'collected');
});

test('partial refunds: the total refunded so far, whichever object PayPal sends; never the capture’s own amount', async () => {
  const ref = String((await row(a.id)).payment_ref);
  const marked = async () => [(await row(a.id)).status, (await row(a.id)).last_error];
  await pp.refund(ref, 200); // of $15.00
  await pp.refund(ref, 300);
  await pp.idle();
  assert.deepEqual(await marked(), ['collected', 'partially_refunded: 500'], 'both refunds, not the last one');
  const audit = body<{ problems: string[] }>(await owner('GET', '/v1/audit')).problems;
  assert.ok(audit.some((x) => x.includes('1500 collected, 500 refunded since')), audit.join('; '));
  // The capture itself as the payload: its amount is what was captured, not what was refunded.
  const { db } = await import('../src/db');
  db.prepare('UPDATE pledges SET last_error = NULL WHERE id = ?').run(a.id);
  pp.send('PAYMENT.CAPTURE.REFUNDED', { ...pp.captures.get(ref)!, links: [{ rel: 'self', href: `${pp.baseUrl}/v2/payments/captures/${ref}` }] });
  await pp.idle();
  assert.deepEqual(await marked(), ['collected', 'partially_refunded: an amount the provider did not say']);
});

test('a dispute takes the pledge off the board; won or canceled puts it back; lost or undecided does not', async () => {
  const ref = String((await row(a.id)).payment_ref);
  const status = async () => (await row(a.id)).status;
  const dispute = (type: string, more: object = {}) => (pp.send(`CUSTOMER.DISPUTE.${type}`, { dispute_id: 'PP-D-1', disputed_transactions: [{ seller_transaction_id: ref }], ...more }), pp.idle());
  for (const outcome_code of ['RESOLVED_SELLER_FAVOUR', 'CANCELED_BY_BUYER']) {
    await dispute('CREATED');
    assert.equal(await status(), 'disputed');
    for (const other of ['RESOLVED_BUYER_FAVOUR', 'RESOLVED_WITH_PAYOUT', 'NONE', undefined]) {
      await dispute('RESOLVED', other ? { dispute_outcome: { outcome_code: other } } : {});
      assert.equal(await status(), 'disputed', String(other));
    }
    await dispute('RESOLVED', { dispute_outcome: { outcome_code } });
    assert.equal(await status(), 'collected', outcome_code);
  }
});

test('a full refund in PayPal (refund-object payload) marks the pledge refunded and off the board', async () => {
  const ra = await row(a.id);
  const res = await fetch(`${pp.baseUrl}/refund/${ra.payment_ref}`, { method: 'POST' });
  assert.equal(res.status, 200);
  await pp.idle();
  assert.equal((await row(a.id)).status, 'refunded');
  assert.equal((await board(feature)).collected_cents, 700);
});

test('the PayPal return page needs the pledge’s secret before it calls PayPal', async () => {
  const g = await pricedItem(ctx, 'PayPal secret', 30);
  const c = await pledge(g, 600);
  await approve(c.approve);
  await ctx.app.inject({ method: 'GET', url: `/pledge/paypal-return?pledge=${c.id}&t=wrong` });
  assert.equal((await row(c.id)).status, 'pending', 'no secret, no PayPal call');
  await ctx.app.inject({ method: 'GET', url: `/pledge/paypal-return?pledge=${c.id}&t=${c.token}` });
  await pp.idle();
  assert.equal((await row(c.id)).status, 'active');
});

test('audit is clean after every PayPal path above', async () => {
  const a2 = body<{ ok: boolean; problems: string[] }>(await owner('GET', '/v1/audit'));
  assert.deepEqual(a2.problems, []);
});
