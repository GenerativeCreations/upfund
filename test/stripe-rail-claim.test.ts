import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { InvoiceAbandoned } from '../src/core';
import { createStripeRail } from '../src/rails/stripe';
import { startFakeStripe, type FakeStripe } from '../src/dev/fake-stripe';

// The REAL Stripe rail (src/rails/stripe.ts) against the dev fake Stripe over HTTP: when the
// attempt's claim goes stale between steps, the rail stops before any later step with an outside
// effect (finalize, send). The property test's fake has its own copy of these checks; this one
// proves the shipped rail's.
let fake: FakeStripe;
before(async () => {
  fake = await startFakeStripe({ webhookSecret: 'whsec_claim', deliver: async () => 200 });
});
after(async () => fake.close());

const rail = () => createStripeRail({ secretKey: 'sk_test_claim', webhookSecret: 'whsec_claim', api: { host: '127.0.0.1', port: fake.port, protocol: 'http' } });
const billing = { name: 'Claim Co', email: 'ap@claim.test', poNumber: null, reference: null, address: null, taxId: null, revision: 0 };
let n = 0;

/** Run one invoice attempt whose claim goes stale at the given still() call (1-based), or never. */
async function attempt(o: { staleAtStill?: number; refuseInvoiceRecord?: boolean }) {
  const pledgeId = `claim-test-${++n}`;
  let stillCalls = 0;
  const recorded: { customer?: string; invoice?: string } = {};
  const from = fake.log.length;
  let outcome: unknown;
  try {
    outcome = await rail().collect.invoice!({
      pledgeId,
      amountCents: 50_000,
      customerRef: null,
      invoiceRef: null,
      billing,
      description: 'Pledge toward "X", shipped: https://example.com/r',
      daysUntilDue: 30,
      safeWithoutSearch: true,
      remember: {
        customer: (ref) => ((recorded.customer = ref), true),
        invoice: (ref) => ((recorded.invoice = ref), !o.refuseInvoiceRecord),
        still: () => ++stillCalls !== o.staleAtStill && !(o.staleAtStill !== undefined && stillCalls > o.staleAtStill),
      },
    });
  } catch (e) {
    outcome = e;
  }
  const calls = fake.log.slice(from);
  return { outcome, calls, recorded, finalized: calls.some((c) => c.endsWith('/finalize')), sent: calls.some((c) => c.endsWith('/send')) };
}

test('a claim that holds throughout: the invoice is made, finalized and sent', async () => {
  const r = await attempt({});
  assert.ok(!(r.outcome instanceof Error), String(r.outcome));
  assert.ok(r.finalized && r.sent);
});

test('stale before the customer is made: nothing is asked of Stripe at all', async () => {
  const r = await attempt({ staleAtStill: 1 });
  assert.ok(r.outcome instanceof InvoiceAbandoned);
  assert.equal((r.outcome as InvoiceAbandoned).made, null);
  assert.ok(!r.calls.some((c) => c.startsWith('POST')), r.calls.join(', '));
});

test('stale before the invoice is made: no invoice, no finalize, no send', async () => {
  const r = await attempt({ staleAtStill: 2 });
  assert.ok(r.outcome instanceof InvoiceAbandoned);
  assert.ok(!r.calls.some((c) => c === 'POST /v1/invoices'), r.calls.join(', '));
  assert.ok(!r.finalized && !r.sent);
});

test('the record of the new invoice is refused (the claim moved on): it stops with the invoice for the engine to withdraw', async () => {
  const r = await attempt({ refuseInvoiceRecord: true });
  assert.ok(r.outcome instanceof InvoiceAbandoned);
  assert.equal((r.outcome as InvoiceAbandoned).made, r.recorded.invoice);
  assert.ok(!r.finalized && !r.sent, r.calls.join(', '));
});

test('stale before finalizing: never finalized or sent', async () => {
  const r = await attempt({ staleAtStill: 3 });
  assert.ok(r.outcome instanceof InvoiceAbandoned);
  assert.ok(!r.finalized && !r.sent, r.calls.join(', '));
});

test('stale before sending: finalized, never sent', async () => {
  const r = await attempt({ staleAtStill: 4 });
  assert.ok(r.outcome instanceof InvoiceAbandoned);
  assert.ok(r.finalized && !r.sent, r.calls.join(', '));
});

test('a charge or pay link made long ago is adopted however many the customer has had since (a sponsor’s matches share one)', async () => {
  const customer = 'cus_sponsor';
  const old = (kind: 'payment_intents' | 'invoices', id: string, pledgeId: string, more: object) => fake.state[kind].set(id, { id, object: kind, customer, metadata: { pledge_id: pledgeId }, ...more });
  old('payment_intents', 'pi_old', 'match-old', { status: 'succeeded' });
  old('invoices', 'in_old', 'match-old', { status: 'open', hosted_invoice_url: 'https://pay.test/in_old' });
  for (let k = 0; k < 130; k++) {
    old('payment_intents', `pi_${k}`, `match-${k}`, { status: 'succeeded' });
    old('invoices', `in_${k}`, `match-${k}`, { status: 'paid', hosted_invoice_url: `https://pay.test/in_${k}` });
  }
  const made = [fake.state.payment_intents.size, fake.state.invoices.size];
  const r = await rail().collect.charge({ pledgeId: 'match-old', amountCents: 500, customerRef: customer, paymentMethodRef: 'pm_x', email: null, description: 'retry' });
  assert.deepEqual(r, { ok: true, paymentRef: 'pi_old', settled: true });
  const link = await rail().collect.payLink!({ pledgeId: 'match-old', amountCents: 500, customerRef: customer, email: null, description: 'retry', daysUntilDue: 7 });
  assert.equal(link.ref, 'in_old');
  assert.deepEqual([fake.state.payment_intents.size, fake.state.invoices.size], made, 'nothing new was made');
});

test('an invoice attempt resumed after it was sent does not email the company again', async () => {
  const base = { pledgeId: 'resumed', amountCents: 50_000, billing, description: 'x', daysUntilDue: 30, safeWithoutSearch: true, remember: { customer: () => true, invoice: () => true, still: () => true } };
  const first = await rail().collect.invoice!({ ...base, customerRef: null, invoiceRef: null });
  const again = await rail().collect.invoice!({ ...base, customerRef: first.customerRef, invoiceRef: first.ref });
  assert.equal(again.ref, first.ref);
  assert.equal(fake.state.invoices.get(first.ref)!.emails, 1);
});
