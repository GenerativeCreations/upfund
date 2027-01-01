import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, type PledgeNotice } from '../src/core';
import { memoryRail, memoryStore, singleRail, testSettings } from './core-fakes';

// Company promises on the portable engine, with the in-memory store and provider and a test clock.
const T0 = new Date('2026-10-01T00:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function world(policy: Parameters<typeof testSettings>[0] = {}) {
  let now = T0;
  const store = memoryStore();
  const provider = memoryRail(store, { clock: () => now });
  const sent: PledgeNotice[] = [];
  const settings = testSettings(policy, { companyPledges: true, companyMinCents: 100, companyMaxCents: 100_000 });
  const engine = createEngine({ store, rails: singleRail(provider.rail), settings, clock: () => now, notifier: { send: async (n) => (sent.push(n), { delivered: true }) } });
  provider.attach(engine);
  store.features.set('f', { id: 'f', title: 'F', status: 'roadmap', hidden: false, goal_cents: null, deadline_at: null });
  engine.acceptFeature('f', { goalCents: 1000, days: 30 });
  const promise = (email = 'ap@example.test') => {
    const r = engine.startCompanyPledge({ featureId: 'f', amountCents: 5000, email });
    store.billing.set(r.pledgeId, { name: 'Example Co', email, poNumber: null, reference: null, address: null, taxId: null, revision: 0 });
    return r;
  };
  return { store, provider, engine, sent, promise, at: (d: Date) => (now = d), now: () => now };
}

test('F5: a company can always withdraw before the invoice is sent, even when card pledges cannot be canceled', async () => {
  const w = world({ FUNDER_CANCEL: 'never' });
  const r = w.promise();
  w.engine.acceptCompanyPledge(r.pledgeId);
  assert.equal(await w.engine.cancelPledge(r.pledgeId, r.manageToken), 'released');
  // A card pledge on the same terms still can't be.
  const card = await w.engine.startPledge({ featureId: 'f', amountCents: 500, successUrl: () => '', cancelUrl: () => '' });
  w.provider.completeCheckout(w.store.getPledge(card.pledgeId)!.checkout_ref!, 'ok');
  while (w.provider.webhooks.length) await w.provider.webhooks.shift()!.run();
  await assert.rejects(w.engine.cancelPledge(card.pledgeId, card.manageToken), /cancel_not_allowed/);
});

test('F7: a promise stranded in invoicing by a test → live key switch waits, unflagged by attempts, and the maintainer releases it', async () => {
  const w = world();
  const r = w.promise();
  w.engine.acceptCompanyPledge(r.pledgeId);
  w.provider.crashNextInvoice(3); // the invoice is made and finalized; the process stops before hearing back
  await w.engine.shipFeature('f', 'https://example.com/r');
  let p = w.store.getPledge(r.pledgeId)!;
  assert.equal(p.status, 'invoicing');
  assert.ok(p.pay_link_ref, 'recorded before the stop');
  w.provider.setLive(true); // the operator switches to live keys
  for (let i = 1; i <= 10; i++) await w.engine.sweep(new Date(T0.getTime() + i * HOUR));
  p = w.store.getPledge(r.pledgeId)!;
  assert.equal(p.status, 'invoicing', 'never invoiced across modes');
  assert.equal(p.invoice_attempts ?? 0, 1, 'a mode mismatch is not a provider failure');
  assert.match(String(p.last_error), /mode_mismatch/);
  const released = await w.engine.releaseStuckPromise(r.pledgeId, new Date(T0.getTime() + 11 * HOUR));
  assert.equal(released.status, 'released');
  assert.match(String(released.last_error), /not withdrawn here.*void it in the provider's dashboard/, 'the test-mode invoice is flagged for the maintainer');
  assert.equal(w.provider.companyInvoices.get(p.pay_link_ref!)!.status, 'open');
});

test('F7: switched back to the right keys, a retry resumes the recorded invoice (one invoice)', async () => {
  const w = world();
  const r = w.promise();
  w.engine.acceptCompanyPledge(r.pledgeId);
  w.provider.crashNextInvoice(2);
  await w.engine.shipFeature('f', 'https://example.com/r');
  w.provider.setLive(true);
  await w.engine.sweep(new Date(T0.getTime() + HOUR));
  w.provider.setLive(false);
  w.at(new Date(T0.getTime() + 3 * DAY)); // idempotency keys long forgotten
  const p = await w.engine.retryStuckPromise(r.pledgeId);
  assert.equal(p.status, 'invoiced');
  assert.equal([...w.provider.companyInvoices.values()].filter((i) => i.pledgeId === r.pledgeId).length, 1);
});

test('nit: an extension never emails a promise the maintainer has not accepted; an accepted one gets the company wording', async () => {
  const w = world();
  const unaccepted = w.promise('stranger@example.test');
  const accepted = w.promise('ap@example.test');
  w.engine.acceptCompanyPledge(accepted.pledgeId);
  await w.engine.extendDeadline('f', { days: 10, manageUrl: () => 'https://x/m' });
  assert.deepEqual(w.sent.map((n) => n.pledgeId), [accepted.pledgeId]);
  assert.equal(w.sent[0].kind === 'deadline_extended' && w.sent[0].company, true);
  assert.notEqual(w.store.getPledge(unaccepted.pledgeId)!.deadline_at, w.store.getFeature('f')!.deadline_at, 'unaccepted keeps the deadline it saw');
  assert.equal(w.store.getPledge(accepted.pledgeId)!.deadline_at, w.store.getFeature('f')!.deadline_at, 'accepted and told: moved');
});

test('nit: an invoice voided while its promise is still being invoiced ends it unpaid; the attempt in flight changes nothing', async () => {
  const w = world();
  const r = w.promise();
  w.engine.acceptCompanyPledge(r.pledgeId);
  w.provider.crashNextInvoice(3);
  await w.engine.shipFeature('f', 'https://example.com/r');
  const ref = w.store.getPledge(r.pledgeId)!.pay_link_ref!;
  assert.equal(w.store.getPledge(r.pledgeId)!.status, 'invoicing');
  assert.ok(w.provider.voidCompanyInvoice(ref));
  await w.provider.webhooks.pop()!.run();
  const p = w.store.getPledge(r.pledgeId)!;
  assert.equal(p.status, 'unpaid');
  assert.equal(p.last_error, 'invoice_voided');
  await w.engine.sweep(new Date(T0.getTime() + HOUR));
  assert.equal(w.store.getPledge(r.pledgeId)!.status, 'unpaid');
});

// ─── N1: the maintainer's recovery never races an attempt into an untracked invoice ──────────

/** Wait for the engine to get there; if it never does, fail rather than hang. */
async function until(cond: () => boolean) {
  for (let k = 0; !cond(); k++) {
    assert.ok(k < 100_000, `never happened: ${cond}`);
    await new Promise((x) => setImmediate(x));
  }
}
async function heldAttempt(step: 1 | 2 | 3 | 4) {
  const w = world();
  const r = w.promise();
  w.engine.acceptCompanyPledge(r.pledgeId);
  w.provider.pauseNextInvoice(step);
  const ship = w.engine.shipFeature('f', 'https://example.com/r'); // its invoice attempt is held at `step`
  await until(() => w.provider.pausedCount() > 0);
  return { w, r, ship };
}
const live = (w: ReturnType<typeof world>, id: string) => [...w.provider.companyInvoices.values()].filter((i) => i.pledgeId === id && (i.status === 'draft' || i.status === 'open'));

for (const step of [1, 2, 3, 4] as const) {
  test(`N1: an attempt held at step ${step}: release is refused while it may run; after the lease it is released, and the attempt, resumed, leaves no live invoice`, async () => {
    const { w, r, ship } = await heldAttempt(step);
    await assert.rejects(w.engine.releaseStuckPromise(r.pledgeId, new Date(T0.getTime() + 60_000)), /attempt_in_flight/);
    await assert.rejects(w.engine.cancelPledge(r.pledgeId, r.manageToken, new Date(T0.getTime() + 60_000)), /too_late/);
    // The attempt outlives its lease (a hung connection); the maintainer releases.
    const later = new Date(T0.getTime() + 10 * 60_000);
    w.at(later);
    const released = await w.engine.releaseStuckPromise(r.pledgeId, later);
    assert.equal(released.status, 'released');
    w.provider.resumePaused();
    await ship;
    assert.equal(w.store.getPledge(r.pledgeId)!.status, 'released');
    assert.deepEqual(live(w, r.pledgeId), [], 'no live invoice left behind, recorded or not');
  });
}

test('N1: an attempt held after it made an invoice, then taken over by a second attempt after the lease: one invoice, still tracked', async () => {
  const { w, r, ship } = await heldAttempt(4);
  const later = new Date(T0.getTime() + 10 * 60_000);
  w.at(later);
  await w.engine.sweep(later); // a second attempt claims it and resumes the recorded invoice
  assert.equal(w.store.getPledge(r.pledgeId)!.status, 'invoiced');
  w.provider.resumePaused();
  await ship; // the first attempt finds its claim gone; the invoice is the record's own, so it stays
  const p = w.store.getPledge(r.pledgeId)!;
  assert.equal(p.status, 'invoiced');
  assert.deepEqual(live(w, r.pledgeId).length, 1);
  assert.equal(w.provider.companyInvoices.get(p.pay_link_ref!)!.status, 'open');
});

test('resume: a recorded invoice already paid (its webhook lost) is collected on the next attempt, not shown as invoiced', async () => {
  const w = world();
  const r = w.promise();
  w.engine.acceptCompanyPledge(r.pledgeId);
  w.provider.crashNextInvoice(3);
  await w.engine.shipFeature('f', 'https://example.com/r');
  const ref = w.store.getPledge(r.pledgeId)!.pay_link_ref!;
  w.provider.payCompanyInvoice(ref);
  w.provider.webhooks.length = 0; // the "paid" webhook is lost
  await w.engine.sweep(new Date(T0.getTime() + HOUR));
  const p = w.store.getPledge(r.pledgeId)!;
  assert.equal(p.status, 'collected');
  assert.equal(p.pay_link_ref, ref);
});

test('N4: search down: a first attempt invoices; a later retry with nothing recorded and old keys waits, then finds the invoice', async () => {
  const w = world();
  w.provider.setSearchDown(true);
  const r = w.promise();
  w.engine.acceptCompanyPledge(r.pledgeId);
  w.provider.crashNextInvoice(1); // Stripe made the customer; the process stopped before recording it
  await w.engine.shipFeature('f', 'https://example.com/r');
  assert.equal(w.store.getPledge(r.pledgeId)!.status, 'invoicing');
  // Two days on (keys forgotten), nothing recorded, search down: no new invoice is risked.
  await w.engine.sweep(new Date(T0.getTime() + 2 * DAY));
  let p = w.store.getPledge(r.pledgeId)!;
  assert.equal(p.status, 'invoicing');
  assert.match(String(p.last_error), /search unavailable/);
  assert.equal(live(w, r.pledgeId).length, 0);
  w.provider.setSearchDown(false);
  await w.engine.sweep(new Date(T0.getTime() + 2 * DAY + HOUR));
  p = w.store.getPledge(r.pledgeId)!;
  assert.equal(p.status, 'invoiced');
  assert.equal(live(w, r.pledgeId).length, 1);
});

// ─── Third review: T1 and the claim checks (T3) ──────────────────────────────────────────────

test('T1: a late attempt never withdraws the invoice its successor is adopting', async () => {
  const w = world();
  const r = w.promise();
  w.engine.acceptCompanyPledge(r.pledgeId);
  w.provider.pauseNextInvoice(5); // A: Stripe made invoice Y; A hasn't recorded it (a slow response)
  const a = w.engine.shipFeature('f', 'https://example.com/r');
  await until(() => w.provider.pausedCount() === 1);
  const y = [...w.provider.companyInvoices.entries()].find(([, v]) => v.pledgeId === r.pledgeId)![0];
  const later = new Date(T0.getTime() + 10 * 60_000); // past A's lease
  w.at(later);
  w.provider.pauseNextInvoice(5); // B: claims, lists by customer, finds Y; held before recording it
  const b = w.engine.sweep(later);
  await until(() => w.provider.pausedCount() === 2);
  w.provider.resumeFirst(); // A's response lands first: its record of Y is refused (B holds the claim)
  await a;
  assert.equal(w.provider.companyInvoices.get(y)!.status, 'draft', 'A left Y for B');
  w.provider.resumeFirst(); // B records Y, finalizes and sends it
  await b;
  const p = w.store.getPledge(r.pledgeId)!;
  assert.equal(p.status, 'invoiced');
  assert.equal(p.pay_link_ref, y);
  assert.equal(w.provider.companyInvoices.get(y)!.status, 'open');
  assert.equal(w.provider.companyInvoices.get(y)!.sends, 1);
});

test('T1: a recorded invoice that no longer exists is forgotten, and the next attempt makes a live one', async () => {
  const w = world();
  const r = w.promise();
  w.engine.acceptCompanyPledge(r.pledgeId);
  w.provider.crashNextInvoice(1);
  await w.engine.shipFeature('f', 'https://example.com/r');
  w.store.updatePledge(r.pledgeId, {}, { pay_link_ref: 'in_deleted' }); // a recorded draft someone deleted
  await w.engine.sweep(new Date(T0.getTime() + HOUR));
  let p = w.store.getPledge(r.pledgeId)!;
  assert.equal(p.status, 'invoicing');
  assert.equal(p.pay_link_ref, null, 'the dead id is not retried');
  await w.engine.sweep(new Date(T0.getTime() + 2 * HOUR));
  p = w.store.getPledge(r.pledgeId)!;
  assert.equal(p.status, 'invoiced');
  assert.equal(live(w, r.pledgeId).length, 1);
});

test('T3: a re-claim keeps the status invoicing; the old attempt, resumed before sending, sends nothing (still() stops it)', async () => {
  const w = world();
  const r = w.promise();
  w.engine.acceptCompanyPledge(r.pledgeId);
  w.provider.pauseNextInvoice(4); // A: invoice recorded and finalized; held before sending
  const a = w.engine.shipFeature('f', 'https://example.com/r');
  await until(() => w.provider.pausedCount() === 1);
  const later = new Date(T0.getTime() + 10 * 60_000);
  w.at(later);
  await w.engine.retryStuckPromise(r.pledgeId, { now: later }); // B: resumes the same invoice, sends it once
  const ref = w.store.getPledge(r.pledgeId)!.pay_link_ref!;
  assert.equal(w.provider.companyInvoices.get(ref)!.sends, 1);
  w.provider.resumeFirst();
  await a;
  assert.equal(w.provider.companyInvoices.get(ref)!.sends, 1, 'A never sent it a second time');
  assert.equal(w.store.getPledge(r.pledgeId)!.status, 'invoiced');
});

test('T3: after a release voids it, the old attempt resumed before sending sends nothing', async () => {
  const w = world();
  const r = w.promise();
  w.engine.acceptCompanyPledge(r.pledgeId);
  w.provider.pauseNextInvoice(4);
  const a = w.engine.shipFeature('f', 'https://example.com/r');
  await until(() => w.provider.pausedCount() === 1);
  const ref = w.store.getPledge(r.pledgeId)!.pay_link_ref!;
  const later = new Date(T0.getTime() + 10 * 60_000);
  w.at(later);
  await w.engine.releaseStuckPromise(r.pledgeId, later);
  w.provider.resumeFirst();
  await a;
  assert.equal(w.provider.companyInvoices.get(ref)!.sends, 0);
  assert.equal(w.provider.companyInvoices.get(ref)!.status, 'void');
  assert.equal(w.store.getPledge(r.pledgeId)!.last_error, 'released_by_maintainer', 'no spurious "not withdrawn" note for an invoice already void');
});

test('T3: a stale attempt’s record write after a re-claim is refused: a correction is never undone by the old customer', async () => {
  const w = world();
  const r = w.promise('old@example.test');
  w.engine.acceptCompanyPledge(r.pledgeId);
  w.provider.pauseNextInvoice(6); // A: Stripe made the customer (old email); not yet recorded
  const a = w.engine.shipFeature('f', 'https://example.com/r');
  await until(() => w.provider.pausedCount() === 1);
  const later = new Date(T0.getTime() + 10 * 60_000);
  w.at(later);
  await w.engine.prepareCorrection(r.pledgeId, later); // the maintainer corrects the email: a new claim
  const b = w.store.billing.get(r.pledgeId)!;
  w.store.billing.set(r.pledgeId, { ...b, email: 'new@example.test', revision: b.revision + 1 });
  w.provider.resumeFirst(); // A tries to record its old-email customer: refused (mine)
  await a;
  assert.equal(w.store.getPledge(r.pledgeId)!.customer_ref, null);
  await w.engine.sweep(new Date(later.getTime() + 10 * 60_000));
  const p = w.store.getPledge(r.pledgeId)!;
  assert.equal(p.status, 'invoiced');
  assert.equal(w.provider.companyCustomers.get(p.customer_ref!)!.email, 'new@example.test');
});

test('nit: an older row with no first-claim time, or one in the future (a clock moved back), searches rather than assuming no earlier invoice', async () => {
  for (const firstClaim of [null, '2027-01-01T00:00:00Z']) {
    const w = world();
    w.provider.setSearchDown(true);
    const r = w.promise();
    w.engine.acceptCompanyPledge(r.pledgeId);
    w.provider.crashNextInvoice(1);
    await w.engine.shipFeature('f', 'https://example.com/r');
    w.store.updatePledge(r.pledgeId, {}, { invoice_first_claim_at: firstClaim, customer_ref: null });
    await w.engine.sweep(new Date(T0.getTime() + HOUR));
    const p = w.store.getPledge(r.pledgeId)!;
    assert.equal(p.status, 'invoicing', String(firstClaim));
    assert.match(String(p.last_error), /search unavailable/, 'it needed search, and waited for it');
  }
});

/** An invoice recorded and open, then a re-claim (a second attempt) held at `bStep`, with the status still invoicing. */
async function twoAttempts(aStep: 4 | 7, bStep: 3) {
  const w = world();
  const r = w.promise();
  w.engine.acceptCompanyPledge(r.pledgeId);
  w.provider.pauseNextInvoice(aStep);
  const a = w.engine.shipFeature('f', 'https://example.com/r');
  await until(() => w.provider.pausedCount() === 1);
  const ref = w.store.getPledge(r.pledgeId)!.pay_link_ref!;
  const later = new Date(T0.getTime() + 10 * 60_000);
  w.at(later);
  w.provider.pauseNextInvoice(bStep);
  const b = w.engine.sweep(later);
  await until(() => w.provider.pausedCount() === 2);
  return { w, r, a, b, ref };
}

test('T3: re-claimed, status still invoicing: the old attempt resumed before sending sends nothing (still() checks the claim, not just the status)', async () => {
  const { w, r, a, b, ref } = await twoAttempts(4, 3);
  w.provider.resumeFirst(); // A, before sending, while B holds the claim
  await a;
  assert.equal(w.provider.companyInvoices.get(ref)!.sends, 0, 'A did not send');
  assert.equal(w.store.getPledge(r.pledgeId)!.status, 'invoicing');
  w.provider.resumeFirst(); // B sends it, once
  await b;
  assert.equal(w.provider.companyInvoices.get(ref)!.sends, 1);
  assert.equal(w.store.getPledge(r.pledgeId)!.status, 'invoiced');
});

test('T3: re-claimed, status still invoicing: the old attempt’s final "invoiced" write is refused; the current claimant finishes', async () => {
  const { w, r, a, b } = await twoAttempts(7, 3);
  w.provider.resumeFirst(); // A's answer arrives after B claimed
  await a;
  assert.equal(w.store.getPledge(r.pledgeId)!.status, 'invoicing', 'A wrote nothing');
  w.provider.resumeFirst();
  await b;
  assert.equal(w.store.getPledge(r.pledgeId)!.status, 'invoiced');
});

test('T3: a release whose provider check is slow fails if an attempt claimed the promise meanwhile', async () => {
  const w = world();
  const r = w.promise();
  w.engine.acceptCompanyPledge(r.pledgeId);
  w.provider.crashNextInvoice(3); // recorded, open; the process stopped
  await w.engine.shipFeature('f', 'https://example.com/r');
  const later = new Date(T0.getTime() + 10 * 60_000);
  w.at(later);
  w.provider.pauseNextStatusCheck();
  const release = w.engine.releaseStuckPromise(r.pledgeId, later).then(() => 'released', (e: Error) => e.message);
  await until(() => w.provider.pausedCount() === 1);
  w.provider.pauseNextInvoice(3);
  const b = w.engine.sweep(later); // an attempt claims it while the release waits on Stripe
  await until(() => w.provider.pausedCount() === 2);
  w.provider.resumeFirst();
  assert.equal(await release, 'attempt_in_flight');
  w.provider.resumeFirst();
  await b;
  assert.equal(w.store.getPledge(r.pledgeId)!.status, 'invoiced');
});
