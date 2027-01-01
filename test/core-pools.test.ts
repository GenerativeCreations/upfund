import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, type PledgeNotice } from '../src/core';
import { memoryRail, memoryStore, singleRail, testSettings } from './core-fakes';

// Matching pools ("a match") on the portable engine: the in-memory store and provider, a test clock.
const T0 = new Date('2026-10-01T00:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function world(o: { shipUndoMs?: number } = {}) {
  let now = T0;
  const store = memoryStore();
  const provider = memoryRail(store, { clock: () => now });
  const sent: PledgeNotice[] = [];
  const settings = testSettings({}, { matching: true, poolMinCents: 100, poolMaxCents: 100_000, companyPledges: true, companyMinCents: 100, shipUndoMs: o.shipUndoMs ?? 0 });
  const engine = createEngine({ store, rails: singleRail(provider.rail), settings, clock: () => now, notifier: { send: async (n) => (sent.push(n), { delivered: true }) } });
  provider.attach(engine);
  for (const id of ['a', 'b']) {
    store.features.set(id, { id, project_id: 'p', title: id.toUpperCase(), status: 'roadmap', hidden: false, goal_cents: null, deadline_at: null });
    engine.acceptFeature(id, { goalCents: 10_000, days: 30 });
  }
  const drain = async () => {
    while (provider.webhooks.length) await provider.webhooks.shift()!.run();
  };
  const pledge = async (featureId: string, cents: number, behavior: 'ok' | 'decline' = 'ok') => {
    const r = await engine.startPledge({ featureId, amountCents: cents, successUrl: () => '', cancelUrl: () => '' });
    provider.completeCheckout(store.getPledge(r.pledgeId)!.checkout_ref!, behavior);
    await drain();
    return r.pledgeId;
  };
  const cardPool = async (o: { featureId?: string | null; cap: number; ratio?: number; perCap?: number; days?: number }) => {
    const r = await engine.startPool({ projectId: 'p', featureId: o.featureId ?? null, capCents: o.cap, ratioPct: o.ratio ?? 100, perPledgeCapCents: o.perCap ?? 2500, days: o.days ?? 20, collectBy: 'card', scopeLabel: 'it' });
    provider.completeCheckout(store.getPool(r.poolId)!.checkout_ref!, 'ok');
    await drain();
    engine.acceptPool(r.poolId);
    return r;
  };
  const at = (d: Date) => (now = d);
  const ship = async (id: string) => {
    now = new Date(now.getTime() + 60_000); // a minute on: shipped after any acceptance
    await engine.shipFeature(id, 'https://example.com/r');
    await drain();
  };
  const matches = (poolId: string) => [...store.pledges.values()].filter((p) => p.pool_id === poolId);
  return { store, provider, engine, sent, drain, pledge, cardPool, at, ship, matches, now: () => now };
}

test('a match is charged once, after the item ships and its pledges are collected, on collected pledges only', async () => {
  const w = world();
  const pool = await w.cardPool({ featureId: 'a', cap: 5000, ratio: 100, perCap: 2500 });
  await w.pledge('a', 1000);
  await w.pledge('a', 4000); // counts as $25
  const failed = await w.pledge('a', 2000, 'decline'); // its charge fails: never matched
  await w.ship('a');
  assert.equal(w.matches(pool.poolId).length, 0, 'not while a pledge is still being collected');
  // The failed pledge's pay link lapses (7 days): every pledge is final now.
  w.at(new Date(T0.getTime() + 8 * DAY));
  await w.engine.sweep(w.now());
  await w.drain();
  assert.equal(w.store.getPledge(failed)!.status, 'unpaid');
  const [m] = w.matches(pool.poolId);
  assert.equal(m.amount_cents, 1000 + 2500, '$10 + the first $25 of $40; nothing for the unpaid one');
  assert.equal(m.status, 'collected');
  assert.equal(w.provider.paymentsFor(m.id), 1);
  assert.equal(w.store.lines.filter((l) => l.match_pledge_id === m.id).length, 2);
  await w.engine.sweep(new Date(T0.getTime() + 9 * DAY));
  assert.equal(w.matches(pool.poolId).length, 1, 'once per item, ever');
});

test('a project match runs out across items, earlier settles first, and keeps its card between items', async () => {
  const w = world();
  const pool = await w.cardPool({ cap: 1500, ratio: 100, perCap: 1000 });
  await w.pledge('a', 1000);
  await w.pledge('b', 1000);
  await w.ship('a');
  await w.engine.sweep(new Date(T0.getTime() + HOUR));
  await w.drain();
  await w.ship('b');
  await w.engine.sweep(new Date(T0.getTime() + 2 * HOUR));
  await w.drain();
  const [ma, mb] = w.matches(pool.poolId).sort((x, y) => x.created_at.localeCompare(y.created_at));
  assert.equal(ma.amount_cents, 1000);
  assert.equal(mb.amount_cents, 500, 'what was left of the $15 cap');
  assert.equal(ma.status, 'collected');
  assert.equal(mb.status, 'collected', 'the card was still there for the second item');
  // Nothing left to match and every item closed: the pool ends and its card is let go.
  await w.engine.sweep(new Date(T0.getTime() + 25 * DAY));
  const p = w.store.getPool(pool.poolId)!;
  assert.equal(p.status, 'ended');
  assert.ok(p.method_released_at);
  assert.equal(w.provider.methods.get(p.payment_method_ref!)!.attached, false);
});

test('the sponsor withdraws: nothing more is matched, funders on the item are told, and the card is let go', async () => {
  const w = world();
  const pool = await w.cardPool({ featureId: 'a', cap: 5000 });
  const p1 = await w.pledge('a', 1000);
  await assert.rejects(w.engine.withdrawPool(pool.poolId, { token: 'wrong' }), /pool_not_found/);
  await w.engine.withdrawPool(pool.poolId, { token: pool.manageToken });
  assert.deepEqual(w.sent.map((n) => [n.kind, n.pledgeId]), [['match_withdrawn', p1]]);
  await w.ship('a');
  await w.engine.sweep(new Date(T0.getTime() + 9 * DAY));
  assert.equal(w.matches(pool.poolId).length, 0);
  const p = w.store.getPool(pool.poolId)!;
  assert.equal(p.status, 'withdrawn');
  assert.equal(w.provider.methods.get(p.payment_method_ref!)!.attached, false);
});

test('an item that expires is never matched; the pool ends and lets its card go', async () => {
  const w = world();
  const pool = await w.cardPool({ featureId: 'a', cap: 5000 });
  await w.pledge('a', 1000);
  await w.engine.sweep(new Date(T0.getTime() + 31 * DAY)); // past the item's deadline
  assert.equal(w.store.getFeature('a')!.status, 'expired');
  assert.equal(w.matches(pool.poolId).length, 0);
  const p = w.store.getPool(pool.poolId)!;
  assert.equal(p.status, 'ended');
  assert.equal(w.provider.methods.get(p.payment_method_ref!)!.attached, false);
});

test('pledges saved after the end date, a company promise, and an unaccepted offer: none of them is matched', async () => {
  const w = world();
  const pool = await w.cardPool({ featureId: 'a', cap: 5000, days: 2 });
  const unaccepted = await w.engine.startPool({ projectId: 'p', featureId: 'a', capCents: 5000, ratioPct: 100, perPledgeCapCents: 2500, days: 20, collectBy: 'card', scopeLabel: 'it' });
  w.provider.completeCheckout(w.store.getPool(unaccepted.poolId)!.checkout_ref!, 'ok');
  await w.drain();
  await w.pledge('a', 1000);
  const promise = w.engine.startCompanyPledge({ featureId: 'a', amountCents: 5000, email: 'ap@example.test' });
  w.store.billing.set(promise.pledgeId, { name: 'Co', email: 'ap@example.test', poNumber: null, reference: null, address: null, taxId: null, revision: 0 });
  w.engine.acceptCompanyPledge(promise.pledgeId);
  w.at(new Date(T0.getTime() + 3 * DAY));
  await w.pledge('a', 2000); // after the pool's end date
  await w.ship('a');
  await w.engine.sweep(new Date(T0.getTime() + 3 * DAY + HOUR));
  await w.drain();
  const [m] = w.matches(pool.poolId);
  assert.equal(m.amount_cents, 1000, 'only the pledge saved before the end date');
  assert.equal(w.matches(unaccepted.poolId).length, 0);
  assert.equal(w.store.getPool(unaccepted.poolId)!.status, 'offered');
});

test('an invoice-funded match is invoiced once, after collection, to the sponsor', async () => {
  const w = world();
  const r = await w.engine.startPool({ projectId: 'p', featureId: 'a', capCents: 5000, ratioPct: 50, perPledgeCapCents: 2500, days: 20, collectBy: 'invoice', email: 'sponsor@example.test', scopeLabel: 'it' });
  w.store.poolBilling.set(r.poolId, { name: 'Sponsor Co', email: 'sponsor@example.test', poNumber: 'PO-9', reference: null, address: null, taxId: null, revision: 0 });
  assert.equal(w.store.getPool(r.poolId)!.status, 'offered');
  w.engine.acceptPool(r.poolId);
  await w.pledge('a', 3000);
  await w.ship('a');
  await w.engine.sweep(new Date(T0.getTime() + HOUR));
  await w.drain();
  const [m] = w.matches(r.poolId);
  assert.equal(m.amount_cents, 1250, 'half of the first $25');
  assert.equal(m.status, 'invoiced');
  assert.equal([...w.provider.companyInvoices.values()].filter((i) => i.pledgeId === m.id).length, 1);
  assert.equal(w.store.billingOf!(m.id)!.poNumber, 'PO-9');
});

test('a match too small to charge is recorded, not charged, and the item counts as settled', async () => {
  const w = world();
  const pool = await w.cardPool({ featureId: 'a', cap: 5000, ratio: 25, perCap: 150 });
  await w.pledge('a', 150); // 25% of $1.50 = 37¢, under the 50¢ minimum
  await w.ship('a');
  await w.engine.sweep(new Date(T0.getTime() + HOUR));
  const [m] = w.matches(pool.poolId);
  assert.equal(m.amount_cents, 37);
  assert.equal(m.status, 'released');
  assert.equal(m.last_error, 'match_below_minimum');
  assert.equal(w.provider.calls.filter((c) => c.pledgeId === m.id).length, 0);
});

test('amounts must be whole cents inside the bounds, and matching must be on', async () => {
  const w = world();
  const base = { projectId: 'p', featureId: 'a', ratioPct: 100, perPledgeCapCents: 500, days: 10, collectBy: 'card' as const, scopeLabel: 'it' };
  for (const capCents of [99, 100_001, 1000.5, Number.NaN]) await assert.rejects(w.engine.startPool({ ...base, capCents }), /cap_out_of_range/);
  await assert.rejects(w.engine.startPool({ ...base, capCents: 1000, ratioPct: 400 }), /ratio_out_of_range/);
  const off = createEngine({ store: w.store, rails: singleRail(w.provider.rail), settings: testSettings({}, {}), clock: () => T0 });
  await assert.rejects(off.startPool({ ...base, capCents: 1000 }), /matching_off/);
});

test('the consent text says what the engine does', async () => {
  const w = world();
  const r = await w.engine.startPool({ projectId: 'p', featureId: 'a', capCents: 200_00, ratioPct: 50, perPledgeCapCents: 2500, days: 10, collectBy: 'card', scopeLabel: '#1 "A"' });
  const t = w.store.getPool(r.poolId)!.consent_text;
  for (const s of ['$0.50 for every $1', 'up to $25 of each pledge', 'never more than $200 in total', 'once for each item you match that ships', 'only on pledges actually collected', 'withdraw this offer at any time', 'items that ship after that are not matched; items that shipped before it still are, and are charged as above', 'ship after the maintainer accepts this offer', 'pledges started by the end of', '(UTC) whose card is saved within an hour after that', 'a match that is released, by you or the maintainer, no longer counts toward that; one that fails or goes unpaid still does', "If the card can't be charged then, you will be emailed one request to pay that match, due in 7 days", 'that match lapses and nothing more is asked for it']) {
    assert.ok(t.includes(s), `consent lacks "${s}": ${t}`);
  }
});

test('an item shipped before the offer was accepted is never matched', async () => {
  const w = world();
  await w.pledge('a', 1000);
  await w.ship('a');
  const pool = await w.cardPool({ cap: 5000 }); // project-wide, accepted after a shipped
  await w.engine.sweep(new Date(w.now().getTime() + HOUR));
  await w.drain();
  assert.equal(w.matches(pool.poolId).filter((m) => m.feature_id === 'a').length, 0);
});

test('a company promise paid before the match is still never counted (matches count saved cards only)', async () => {
  const w = world();
  const pool = await w.cardPool({ featureId: 'a', cap: 50_000, perCap: 10_000 });
  await w.pledge('a', 1000);
  await w.pledge('a', 500, 'decline'); // keeps the item open (a pay link) for days
  const promise = w.engine.startCompanyPledge({ featureId: 'a', amountCents: 5000, email: 'ap@example.test' });
  w.store.billing.set(promise.pledgeId, { name: 'Co', email: 'ap@example.test', poNumber: null, reference: null, address: null, taxId: null, revision: 0 });
  w.engine.acceptCompanyPledge(promise.pledgeId);
  await w.ship('a');
  const inv = [...w.provider.companyInvoices.entries()].find(([, v]) => v.pledgeId === promise.pledgeId)![0];
  w.provider.payCompanyInvoice(inv);
  await w.drain();
  assert.equal(w.store.getPledge(promise.pledgeId)!.status, 'collected');
  await w.engine.sweep(new Date(T0.getTime() + 10 * DAY)); // the pay link lapsed: final
  await w.drain();
  const [m] = w.matches(pool.poolId);
  assert.equal(m.amount_cents, 1000, 'the $10 card pledge only');
});

test('a withdrawn offer keeps its card while its match is still being charged, then lets it go', async () => {
  const w = world();
  const pool = await w.cardPool({ featureId: 'a', cap: 5000 });
  await w.pledge('a', 1000);
  await w.ship('a');
  await w.engine.sweep(new Date(w.now().getTime() + HOUR)); // the match is made and charged; its answer still on the way
  const [m] = w.matches(pool.poolId);
  assert.equal(m.status, 'charging');
  await w.engine.withdrawPool(pool.poolId, { maintainer: true });
  const pm = w.store.getPool(pool.poolId)!.payment_method_ref!;
  assert.equal(w.provider.methods.get(pm)!.attached, true, 'not while its match is being charged');
  await w.drain();
  assert.equal(w.store.getPledge(m.id)!.status, 'collected');
  assert.equal(w.provider.methods.get(pm)!.attached, false, 'let go once the match settled');
});

test('L1/L2: the end date is the end of a UTC day; a pledge started by then counts if its card is saved within the hour after', async () => {
  const w = world();
  const pool = await w.cardPool({ featureId: 'a', cap: 50_000, days: 2 });
  const ends = w.store.getPool(pool.poolId)!.ends_at;
  assert.equal(ends, '2026-10-03T23:59:59Z', 'normalised to the end of the stated UTC day');
  const startAt = async (at: string) => {
    w.at(new Date(at));
    const r = await w.engine.startPledge({ featureId: 'a', amountCents: 1000, successUrl: () => '', cancelUrl: () => '' });
    return { id: r.pledgeId, session: w.store.getPledge(r.pledgeId)!.checkout_ref! };
  };
  const saveAt = async (s: { session: string }, at: string) => {
    w.at(new Date(at));
    w.provider.completeCheckout(s.session, 'ok');
    await w.drain();
  };
  const late = await startAt('2026-10-03T23:50:00Z'); // started before the end of the day
  const tooLate = await startAt('2026-10-03T23:55:00Z');
  const after = await startAt('2026-10-04T00:00:30Z'); // started after it
  await saveAt(late, '2026-10-04T00:20:00Z'); // saved 20 minutes after the cutoff: counts
  await saveAt(tooLate, '2026-10-04T01:30:00Z'); // saved 90 minutes after: past the grace
  await saveAt(after, '2026-10-04T00:21:00Z');
  await w.ship('a');
  await w.engine.sweep(new Date(w.now().getTime() + HOUR));
  await w.drain();
  const [m] = w.matches(pool.poolId);
  assert.equal(m.amount_cents, 1000, 'only the pledge started in time and saved within the hour');
  assert.deepEqual(w.store.lines.filter((l) => l.match_pledge_id === m.id).map((l) => l.pledge_id), [late.id]);
});

test('L3: a match invoice’s billing details are never corrected through the company path', async () => {
  const w = world();
  const r = await w.engine.startPool({ projectId: 'p', featureId: 'a', capCents: 5000, ratioPct: 100, perPledgeCapCents: 2500, days: 20, collectBy: 'invoice', email: 'sponsor@example.test', scopeLabel: 'it' });
  w.store.poolBilling.set(r.poolId, { name: 'Sponsor Co', email: 'sponsor@example.test', poNumber: null, reference: null, address: null, taxId: null, revision: 0 });
  w.engine.acceptPool(r.poolId);
  await w.pledge('a', 1000);
  w.provider.crashNextInvoice(1);
  await w.ship('a');
  await w.engine.sweep(new Date(w.now().getTime() + HOUR));
  const [m] = w.matches(r.poolId);
  assert.equal(m.status, 'invoicing');
  await assert.rejects(w.engine.prepareCorrection(m.id, new Date(w.now().getTime() + 2 * HOUR)), /match_billing_not_correctable/);
  // Release and retry stay available.
  const retried = await w.engine.retryStuckPromise(m.id, { now: new Date(w.now().getTime() + 2 * HOUR) });
  assert.equal(retried.status, 'invoiced');
});

const BY = [
  ['the sponsor', (p: { manageToken: string }) => ({ token: p.manageToken })],
  ['the maintainer', () => ({ maintainer: true as const })],
] as const;

for (const [who, by] of BY) {
  test(`P4: ${who} withdraws after an item shipped, before its match is worked out: exactly one match, charged, then the card goes`, async () => {
    const w = world();
    const pool = await w.cardPool({ featureId: 'a', cap: 5000, perCap: 2500 });
    await w.pledge('a', 1000);
    await w.pledge('a', 4000); // counts as $25
    await w.ship('a'); // charged and collected; the match itself waits for the sweep
    assert.equal(w.matches(pool.poolId).length, 0, 'not worked out yet');
    assert.deepEqual(w.engine.poolOwed(pool.poolId).map((o) => [o.featureId, o.matchCents]), [['a', null]], 'owed, before the withdrawal');
    w.at(new Date(w.now().getTime() + 60_000));
    await w.engine.withdrawPool(pool.poolId, by(pool));
    const pm = w.store.getPool(pool.poolId)!.payment_method_ref!;
    assert.equal(w.store.getPool(pool.poolId)!.status, 'withdrawn');
    assert.equal(w.provider.methods.get(pm)!.attached, true, 'the card stays: a match is still owed on it');
    assert.deepEqual(w.engine.poolOwed(pool.poolId).map((o) => o.featureId), ['a'], 'still owed after the withdrawal');
    await w.engine.sweep(new Date(w.now().getTime() + HOUR));
    await w.drain();
    const ms = w.matches(pool.poolId);
    assert.equal(ms.length, 1);
    assert.equal(ms[0].amount_cents, 1000 + 2500);
    assert.equal(ms[0].status, 'collected');
    assert.equal(w.provider.paymentsFor(ms[0].id), 1, 'one charge');
    assert.equal(w.provider.methods.get(pm)!.attached, false, 'let go once nothing is awaiting a match');
    assert.ok(w.store.getPool(pool.poolId)!.method_released_at);
    assert.deepEqual(w.engine.poolOwed(pool.poolId), [], 'nothing owed once settled');
    await w.engine.sweep(new Date(w.now().getTime() + 9 * DAY));
    await w.drain();
    assert.equal(w.matches(pool.poolId).length, 1, 'once, ever');
    assert.equal(w.provider.paymentsFor(ms[0].id), 1);
  });

  test(`P4: ${who} withdraws a project match: the item shipped before is matched, the one shipped after never is, the cap holds`, async () => {
    const w = world();
    const pool = await w.cardPool({ cap: 1500, perCap: 1000 });
    await w.pledge('a', 1000);
    await w.pledge('b', 1000);
    await w.ship('a');
    w.at(new Date(w.now().getTime() + 60_000));
    await w.engine.withdrawPool(pool.poolId, by(pool));
    await w.ship('b'); // after the withdrawal
    await w.engine.sweep(new Date(w.now().getTime() + HOUR));
    await w.drain();
    await w.engine.sweep(new Date(w.now().getTime() + 9 * DAY));
    await w.drain();
    const ms = w.matches(pool.poolId);
    assert.deepEqual(ms.map((m) => [m.feature_id, m.amount_cents, m.status]), [['a', 1000, 'collected']], 'only the item that shipped before the withdrawal');
    const p = w.store.getPool(pool.poolId)!;
    assert.equal(p.status, 'withdrawn');
    assert.equal(w.provider.methods.get(p.payment_method_ref!)!.attached, false);
  });
}

test('P4: two items shipped before the withdrawal share what is left of the cap, earlier settles first', async () => {
  const w = world();
  const pool = await w.cardPool({ cap: 1500, perCap: 1000 });
  await w.pledge('a', 1000);
  await w.pledge('b', 1000);
  const late = await w.pledge('b', 500, 'decline'); // keeps b's match waiting (an open pay link)
  await w.ship('a');
  await w.ship('b');
  w.at(new Date(w.now().getTime() + 60_000)); // a later second than the ship: it is owed
  await w.engine.withdrawPool(pool.poolId, { token: pool.manageToken });
  await w.engine.sweep(new Date(w.now().getTime() + HOUR));
  await w.drain();
  assert.deepEqual(w.matches(pool.poolId).map((m) => [m.feature_id, m.amount_cents]), [['a', 1000]], 'b still waits on its pay link');
  const pm = w.store.getPool(pool.poolId)!.payment_method_ref!;
  assert.equal(w.provider.methods.get(pm)!.attached, true, "kept for b's match");
  await w.engine.sweep(new Date(T0.getTime() + 9 * DAY)); // b's pay link lapses
  await w.drain();
  assert.equal(w.store.getPledge(late)!.status, 'unpaid');
  await w.engine.sweep(new Date(T0.getTime() + 9 * DAY + HOUR));
  await w.drain();
  const ms = w.matches(pool.poolId).sort((x, y) => x.created_at.localeCompare(y.created_at));
  assert.deepEqual(ms.map((m) => [m.feature_id, m.amount_cents, m.status]), [['a', 1000, 'collected'], ['b', 500, 'collected']], 'what was left of the $15 cap');
  assert.equal(w.provider.methods.get(pm)!.attached, false);
});

test('P4: withdrawn before anything shipped: nothing is owed or matched, and the card goes at once', async () => {
  const w = world();
  const pool = await w.cardPool({ featureId: 'a', cap: 5000 });
  await w.pledge('a', 1000);
  await w.engine.withdrawPool(pool.poolId, { maintainer: true });
  assert.deepEqual(w.engine.poolOwed(pool.poolId), []);
  const pm = w.store.getPool(pool.poolId)!.payment_method_ref!;
  assert.equal(w.provider.methods.get(pm)!.attached, false);
  await w.ship('a');
  await w.engine.sweep(new Date(w.now().getTime() + 9 * DAY));
  await w.drain();
  assert.equal(w.matches(pool.poolId).length, 0);
});

test('P4: withdrawn inside a ship’s undo window: owed if the ship stands, nothing if it is taken back', async () => {
  for (const undo of [false, true]) {
    const w = world({ shipUndoMs: HOUR });
    const pool = await w.cardPool({ featureId: 'a', cap: 5000 });
    await w.pledge('a', 1000);
    await w.ship('a'); // shipping: the undo window is open
    w.at(new Date(w.now().getTime() + 60_000)); // a later second than the ship: it is owed
    await w.engine.withdrawPool(pool.poolId, { token: pool.manageToken });
    assert.deepEqual(w.engine.poolOwed(pool.poolId).map((o) => [o.featureId, o.undoable]), [['a', true]]);
    const pm = w.store.getPool(pool.poolId)!.payment_method_ref!;
    assert.equal(w.provider.methods.get(pm)!.attached, true, 'kept while the ship may stand');
    if (undo) w.engine.undoShip('a');
    await w.engine.sweep(new Date(w.now().getTime() + 2 * HOUR));
    await w.drain();
    await w.engine.sweep(new Date(w.now().getTime() + 3 * HOUR));
    await w.drain();
    if (undo) {
      assert.equal(w.matches(pool.poolId).length, 0, 'the ship was taken back: nothing owed');
      // Shipped again later, after the withdrawal: never matched.
      await w.ship('a');
      await w.engine.sweep(new Date(w.now().getTime() + 5 * HOUR));
      await w.drain();
      assert.equal(w.matches(pool.poolId).length, 0);
    } else {
      assert.deepEqual(w.matches(pool.poolId).map((m) => [m.amount_cents, m.status]), [[1000, 'collected']]);
    }
    assert.equal(w.provider.methods.get(pm)!.attached, false, `card let go (undo=${undo})`);
  }
});

test('P4: an invoice-funded match withdrawn after its item shipped is still invoiced, once', async () => {
  const w = world();
  const r = await w.engine.startPool({ projectId: 'p', featureId: 'a', capCents: 5000, ratioPct: 50, perPledgeCapCents: 2500, days: 20, collectBy: 'invoice', email: 'sponsor@example.test', scopeLabel: 'it' });
  w.store.poolBilling.set(r.poolId, { name: 'Sponsor Co', email: 'sponsor@example.test', poNumber: null, reference: null, address: null, taxId: null, revision: 0 });
  w.engine.acceptPool(r.poolId);
  await w.pledge('a', 3000);
  await w.ship('a');
  w.at(new Date(w.now().getTime() + 60_000)); // a later second than the ship: it is owed
  await w.engine.withdrawPool(r.poolId, { token: r.manageToken });
  await w.engine.sweep(new Date(w.now().getTime() + HOUR));
  await w.drain();
  const [m] = w.matches(r.poolId);
  assert.equal(m.amount_cents, 1250);
  assert.equal(m.status, 'invoiced');
  assert.equal([...w.provider.companyInvoices.values()].filter((i) => i.pledgeId === m.id).length, 1);
});

test('P4: the consent says an item that shipped before a withdrawal is still matched (card and invoice)', async () => {
  const w = world();
  const card = await w.engine.startPool({ projectId: 'p', featureId: 'a', capCents: 5000, ratioPct: 100, perPledgeCapCents: 2500, days: 10, collectBy: 'card', scopeLabel: 'it' });
  const inv = await w.engine.startPool({ projectId: 'p', featureId: 'a', capCents: 5000, ratioPct: 100, perPledgeCapCents: 2500, days: 10, collectBy: 'invoice', email: 'sponsor@example.test', scopeLabel: 'it' });
  assert.match(w.store.getPool(card.poolId)!.consent_text, /items that shipped before it still are, and are charged as above\.$/);
  assert.match(w.store.getPool(inv.poolId)!.consent_text, /items that shipped before it still are, and are invoiced as above\.$/);
});


test('P4 edge: a withdrawal and a ship in the same second owe nothing, and a card already let go is never charged', async () => {
  for (const who of ['sponsor', 'maintainer'] as const) {
    const w = world();
    const pool = await w.cardPool({ featureId: 'a', cap: 5000 });
    await w.pledge('a', 1000);
    const second = Math.ceil((w.now().getTime() + 60_000) / 1000) * 1000;
    w.at(new Date(second + 100)); // withdrawn at .100: nothing shipped, so the card goes at once
    await w.engine.withdrawPool(pool.poolId, who === 'sponsor' ? { token: pool.manageToken } : { maintainer: true });
    const pm = w.store.getPool(pool.poolId)!.payment_method_ref!;
    assert.equal(w.provider.methods.get(pm)!.attached, false);
    w.at(new Date(second + 900)); // shipped at .900, the same stored second
    await w.engine.shipFeature('a', 'https://example.com/r');
    await w.drain();
    assert.equal(w.store.getFeature('a')!.shipped_at, w.store.getPool(pool.poolId)!.closed_at, 'stored to the same second');
    assert.deepEqual(w.engine.poolOwed(pool.poolId), [], 'nothing owed: the sponsor withdrew in that second');
    await w.engine.sweep(new Date(second + HOUR));
    await w.drain();
    await w.engine.sweep(new Date(second + 9 * DAY));
    await w.drain();
    assert.equal(w.matches(pool.poolId).length, 0, `no match on a released card (${who})`);
    assert.ok(!w.sent.some((n) => n.kind !== 'match_withdrawn' && w.store.getPledge(n.pledgeId)?.pool_id), 'no pay link or notice for a match');
  }
});

test('backstop: a card pool whose card was let go never gets a match made on it', async () => {
  const w = world();
  const pool = await w.cardPool({ featureId: 'a', cap: 5000 });
  await w.pledge('a', 1000);
  await w.ship('a');
  w.at(new Date(w.now().getTime() + 60_000));
  await w.engine.withdrawPool(pool.poolId, { token: pool.manageToken });
  // Simulate a card let go by some other path while the match is still owed.
  w.store.pools.set(pool.poolId, { ...w.store.getPool(pool.poolId)!, method_released_at: w.store.getPool(pool.poolId)!.closed_at });
  await w.engine.sweep(new Date(w.now().getTime() + HOUR));
  await w.drain();
  assert.equal(w.matches(pool.poolId).length, 0);
  assert.deepEqual(w.engine.poolOwed(pool.poolId), [], 'not shown as owed: it can never be charged');
});

test('a ship in the same second a match on the item was accepted is refused (409, retriable), so the backers keep their match', async () => {
  for (const scope of ['a', null] as const) {
    const w = world();
    const second = Math.ceil(w.now().getTime() / 1000) * 1000 + 5000;
    w.at(new Date(second + 200));
    const pool = await w.cardPool({ featureId: scope, cap: 5000 }); // accepted at .200
    w.at(new Date(second + 300));
    await w.pledge('a', 1000);
    w.at(new Date(second + 700));
    await assert.rejects(w.engine.shipFeature('a', 'https://example.com/r'), (e: { status: number; code: string }) => e.status === 409 && e.code === 'match_just_accepted');
    assert.equal(w.store.getFeature('a')!.status, 'accepted', 'nothing changed');
    w.at(new Date(second + 1000)); // the next second
    await w.engine.shipFeature('a', 'https://example.com/r');
    await w.drain();
    await w.engine.sweep(new Date(second + HOUR));
    await w.drain();
    assert.deepEqual(w.matches(pool.poolId).map((m) => [m.amount_cents, m.status]), [[1000, 'collected']], `matched (scope ${scope ?? 'project'})`);
  }
});

test('a ship taken back after a withdrawal tells its backers the match is gone (the item is open again without it)', async () => {
  const w = world({ shipUndoMs: HOUR });
  const pool = await w.cardPool({ featureId: 'a', cap: 5000 });
  const p1 = await w.pledge('a', 1000);
  await w.ship('a'); // shipping: owed if it stands
  w.at(new Date(w.now().getTime() + 60_000));
  await w.engine.withdrawPool(pool.poolId, { token: pool.manageToken });
  assert.deepEqual(w.sent.map((n) => n.kind), [], 'nobody told at the withdrawal: the item had shipped');
  w.engine.undoShip('a');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.sent.map((n) => [n.kind, n.pledgeId]), [['match_withdrawn', p1]]);
  // Shipped again later (after the withdrawal): never matched, and no second notice on a second undo.
  w.at(new Date(w.now().getTime() + 60_000));
  await w.ship('a');
  w.engine.undoShip('a');
  await new Promise((r) => setImmediate(r));
  assert.equal(w.sent.length, 1);
});

test('an undo with no withdrawn match on the item tells nobody', async () => {
  const w = world({ shipUndoMs: HOUR });
  await w.cardPool({ featureId: 'a', cap: 5000 }); // live, not withdrawn
  await w.pledge('a', 1000);
  await w.ship('a');
  w.engine.undoShip('a');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.sent, []);
});

test('consent: the worst-case card consent fits 1,200 characters whole; a longer one is refused, never cut', async () => {
  const { matchConsent, CARD_CONSENT_MAX, MERCHANT_NAME_MAX } = await import('../src/core');
  const worst = matchConsent({
    merchant: 'M'.repeat(MERCHANT_NAME_MAX),
    scope: `every item of ${'P'.repeat(80)} open for pledges`, // the longest project name (80)
    capCents: 99_999_999,
    ratioPct: 300,
    perPledgeCapCents: 9_999_999,
    endsAt: '2027-09-30T23:59:59Z',
    collectBy: 'card',
    payLinkDays: 30,
  });
  assert.ok(worst.length <= CARD_CONSENT_MAX, `worst case is ${worst.length}`);
  assert.match(worst, /items that shipped before it still are, and are charged as above\.$/);
  const store = memoryStore();
  const provider = memoryRail(store, { clock: () => T0 });
  const engine = createEngine({ store, rails: singleRail(provider.rail), settings: testSettings({}, { matching: true, poolMinCents: 100, poolMaxCents: 100_000, merchant: 'M'.repeat(200) }), clock: () => T0 });
  store.features.set('a', { id: 'a', project_id: 'p', title: 'A', status: 'roadmap', hidden: false, goal_cents: null, deadline_at: null });
  engine.acceptFeature('a', { goalCents: 10_000, days: 30 });
  await assert.rejects(engine.startPool({ projectId: 'p', featureId: 'a', capCents: 5000, ratioPct: 100, perPledgeCapCents: 2500, days: 20, collectBy: 'card', scopeLabel: 'it' }), /consent_too_long/);
  assert.equal(store.pools.size, 0, 'nothing recorded');
});

test('what is still owed, by state: to be worked out, being charged, and an invoice sent and not paid stays listed', async () => {
  const w = world();
  const r = await w.engine.startPool({ projectId: 'p', featureId: 'a', capCents: 5000, ratioPct: 50, perPledgeCapCents: 2500, days: 20, collectBy: 'invoice', email: 'sponsor@example.test', scopeLabel: 'it' });
  w.store.poolBilling.set(r.poolId, { name: 'Sponsor Co', email: 'sponsor@example.test', poNumber: null, reference: null, address: null, taxId: null, revision: 0 });
  w.engine.acceptPool(r.poolId);
  await w.pledge('a', 3000);
  await w.ship('a');
  assert.deepEqual(w.engine.poolOwed(r.poolId).map((o) => [o.state, o.matchCents]), [['pending', null]], 'a ship in this second is already warned about');
  w.at(new Date(w.now().getTime() + 60_000));
  await w.engine.withdrawPool(r.poolId, { token: r.manageToken });
  await w.engine.sweep(new Date(w.now().getTime() + HOUR));
  await w.drain();
  assert.equal(w.matches(r.poolId)[0].status, 'invoiced');
  assert.deepEqual(w.engine.poolOwed(r.poolId).map((o) => [o.state, o.matchCents]), [['invoiced', 1250]], 'sent and unpaid: still listed');
  // Overdue (unpaid, still open): still listed. Paid: gone.
  await w.engine.sweep(new Date(w.now().getTime() + 40 * DAY));
  const m = w.matches(r.poolId)[0];
  if (m.status === 'unpaid') assert.deepEqual(w.engine.poolOwed(r.poolId).map((o) => o.state), ['invoiced']);
  const inv = [...w.provider.companyInvoices.entries()].find(([, v]) => v.pledgeId === m.id)![0];
  w.provider.payCompanyInvoice(inv);
  await w.drain();
  assert.equal(w.store.getPledge(m.id)!.status, 'collected');
  assert.deepEqual(w.engine.poolOwed(r.poolId), []);
});

// ─── Round-3 follow-ups (after 2b2614b): who is told, and that the notice is true ─────────────

test('A: a ship and a withdrawal in the same second: the backers lost a match that was on the board, so they are told (once)', async () => {
  const w = world({ shipUndoMs: HOUR });
  const pool = await w.cardPool({ featureId: 'a', cap: 5000 });
  const p1 = await w.pledge('a', 1000);
  const second = Math.ceil((w.now().getTime() + 60_000) / 1000) * 1000;
  w.at(new Date(second + 100));
  await w.engine.shipFeature('a', 'https://example.com/r'); // shipping, at .100
  w.at(new Date(second + 800));
  await w.engine.withdrawPool(pool.poolId, { token: pool.manageToken }); // .800: owes nothing (strict edge)
  assert.deepEqual(w.engine.poolOwed(pool.poolId), []);
  assert.deepEqual(w.sent.map((n) => [n.kind, n.pledgeId]), [['match_withdrawn', p1]], 'told at the withdrawal');
  w.engine.undoShip('a');
  await new Promise((r) => setImmediate(r));
  assert.equal(w.sent.length, 1, 'no second notice when that ship is undone');
});

test('B: the notice names the withdrawn match, and lists another live match that still applies to the pledge', async () => {
  const w = world({ shipUndoMs: HOUR });
  const one = await w.cardPool({ featureId: 'a', cap: 5000 });
  const other = await w.cardPool({ cap: 5000 }); // project-wide: still covers a
  const elsewhere = await w.cardPool({ featureId: 'b', cap: 5000 }); // another item: never listed
  const p1 = await w.pledge('a', 1000);
  await w.engine.withdrawPool(one.poolId, { token: one.manageToken });
  const n = w.sent.find((x) => x.pledgeId === p1)!;
  assert.equal(n.kind, 'match_withdrawn');
  assert.ok(n.kind === 'match_withdrawn' && n.poolId === one.poolId);
  assert.ok(n.kind === 'match_withdrawn' && JSON.stringify(n.otherPoolIds) === JSON.stringify([other.poolId]), JSON.stringify(n));
  assert.ok(elsewhere.poolId);
  // The other one withdrawn too: its notice lists no other match.
  await w.engine.withdrawPool(other.poolId, { maintainer: true });
  const n2 = w.sent.filter((x) => x.pledgeId === p1)[1];
  assert.ok(n2.kind === 'match_withdrawn' && n2.poolId === other.poolId && n2.otherPoolIds.length === 0, JSON.stringify(n2));
});

test('B: an undo after a withdrawal names that match, and another live match on the item still applies', async () => {
  const w = world({ shipUndoMs: HOUR });
  const one = await w.cardPool({ featureId: 'a', cap: 5000 });
  const other = await w.cardPool({ cap: 5000 });
  const p1 = await w.pledge('a', 1000);
  await w.ship('a');
  w.at(new Date(w.now().getTime() + 60_000));
  await w.engine.withdrawPool(one.poolId, { token: one.manageToken });
  assert.equal(w.sent.length, 0);
  w.engine.undoShip('a');
  await new Promise((r) => setImmediate(r));
  const [n] = w.sent;
  assert.ok(n.kind === 'match_withdrawn' && n.pledgeId === p1 && n.poolId === one.poolId && JSON.stringify(n.otherPoolIds) === JSON.stringify([other.poolId]), JSON.stringify(n));
});

// ─── U3: a match held up by a pledge whose payment method is switched off here ───────────────

/** Two providers: matches ride on Stripe; PayPal can be switched off. */
async function heldWorld(o: { cap?: number; perCap?: number; off?: number[]; on?: number[]; days?: number } = {}) {
  let now = T0;
  const store = memoryStore();
  const stripe = memoryRail(store, { clock: () => now });
  const paypal = memoryRail(store, { clock: () => now });
  paypal.rail.name = 'paypal';
  let paypalOn = true;
  let stripeOn = true;
  const all = () => [...(stripeOn ? [stripe.rail] : []), ...(paypalOn ? [paypal.rail] : [])];
  const byName = (n: string) => all().find((r) => r.name === n);
  const settings = testSettings({}, { matching: true, poolMinCents: 100, poolMaxCents: 100_000, companyPledges: true, companyMinCents: 100 });
  const engine = createEngine({ store, rails: { pick: (n) => (n ? byName(n) : all()[0]), byName }, settings, clock: () => now });
  stripe.attach(engine);
  paypal.attach(engine);
  store.features.set('a', { id: 'a', project_id: 'p', title: 'A', status: 'roadmap', hidden: false, goal_cents: null, deadline_at: null });
  engine.acceptFeature('a', { goalCents: 10_000, days: 30 });
  const drain = async () => {
    for (const x of [stripe, paypal]) while (x.webhooks.length) await x.webhooks.shift()!.run();
  };
  const offer = await engine.startPool({ projectId: 'p', featureId: 'a', capCents: o.cap ?? 10_000, ratioPct: 100, perPledgeCapCents: o.perCap ?? 2500, days: 20, collectBy: 'card', scopeLabel: 'it' });
  stripe.completeCheckout(store.getPool(offer.poolId)!.checkout_ref!, 'ok');
  await drain();
  engine.acceptPool(offer.poolId);
  const pledge = async (railName: string, cents: number) => {
    const r = await engine.startPledge({ featureId: 'a', amountCents: cents, rail: railName, successUrl: () => '', cancelUrl: () => '' });
    (railName === 'paypal' ? paypal : stripe).completeCheckout(store.getPledge(r.pledgeId)!.checkout_ref!, 'ok');
    await drain();
    return r.pledgeId;
  };
  const off = [];
  for (const c of o.off ?? [1000]) off.push(await pledge('paypal', c));
  for (const c of o.on ?? [2000]) await pledge('stripe', c);
  const ship = async () => {
    now = new Date(T0.getTime() + HOUR);
    await engine.shipFeature('a', 'https://example.com/r');
    await drain();
  };
  const match = () => [...store.pledges.values()].find((p) => p.pool_id === offer.poolId);
  return { store, stripe, paypal, engine, drain, ship, match, off, pool: offer.poolId, switchPaypal: (v: boolean) => (paypalOn = v), switchStripe: (v: boolean) => (stripeOn = v), at: (d: Date) => (now = d), now: () => now };
}

test('U3: a pledge whose payment method is switched off holds the match up; nothing settles by itself, the maintainer settles it without that pledge', async () => {
  const w = await heldWorld();
  w.switchPaypal(false);
  await w.ship();
  for (const days of [1, 30, 200]) await w.engine.sweep(new Date(T0.getTime() + days * DAY));
  assert.equal(w.store.getPledge(w.off[0])!.status, 'active');
  assert.equal(w.match(), undefined, 'never settled on its own');
  w.at(new Date(T0.getTime() + 201 * DAY));
  const held = w.engine.heldUpMatch(w.pool, 'a')!;
  assert.deepEqual([held.leftOut.map((p) => p.id), held.matchCents, held.withThemCents], [w.off, 2000, 3000]);
  const m = await w.engine.settleMatchWithout(w.pool, 'a', w.off);
  await w.drain();
  assert.equal(m.amount_cents, 2000);
  assert.equal(w.match()!.status, 'collected');
  assert.equal(w.stripe.paymentsFor(m.id), 1);
  assert.deepEqual(w.store.lines.map((l) => l.matched_cents), [2000]);
  assert.equal(w.store.getPledge(w.off[0])!.status, 'active', 'the pledge itself is untouched');
  // PayPal is switched on again: the pledge is collected, and the sponsor owes nothing more for it.
  w.switchPaypal(true);
  await w.engine.sweep(new Date(T0.getTime() + 202 * DAY));
  await w.drain();
  assert.equal(w.store.getPledge(w.off[0])!.status, 'collected');
  await w.engine.sweep(new Date(T0.getTime() + 203 * DAY));
  assert.equal([...w.store.pledges.values()].filter((p) => p.pool_id === w.pool).length, 1, 'one match per item, ever');
  await assert.rejects(w.engine.settleMatchWithout(w.pool, 'a', w.off), /match_not_held_up/);
});

test('U3: only pledges that are really held up can be left out, exactly the ones named, and never while something else is unsettled', async () => {
  const w = await heldWorld({ off: [1000, 500] });
  await assert.rejects(w.engine.settleMatchWithout(w.pool, 'a', w.off), /match_not_held_up/, 'not shipped');
  w.switchPaypal(false);
  await w.ship();
  await assert.rejects(w.engine.settleMatchWithout(w.pool, 'a', [w.off[0]]), /pledges_changed/, 'another one is held up too');
  await assert.rejects(w.engine.settleMatchWithout(w.pool, 'a', [...w.off, 'someone-else']), /pledges_changed/);
  // One of them is cancelled by its funder meanwhile: what the maintainer agreed to is no longer so.
  await w.engine.cancelPledge(w.off[1], w.engine.manageToken(w.off[1]));
  await assert.rejects(w.engine.settleMatchWithout(w.pool, 'a', w.off), /pledges_changed/);
  assert.equal(w.match(), undefined);
  // A card still being charged is always waited for: it may have been collected.
  const stripeRow = [...w.store.pledges.values()].find((p) => p.rail === 'stripe' && !p.pool_id)!;
  w.store.pledges.set(stripeRow.id, { ...stripeRow, status: 'charging' });
  assert.equal(w.engine.heldUpMatch(w.pool, 'a'), null);
  await assert.rejects(w.engine.settleMatchWithout(w.pool, 'a', [w.off[0]]), /match_not_held_up/);
  w.store.pledges.set(stripeRow.id, stripeRow);
  // With the sponsor's own payment method off there is nothing to charge the match on.
  w.switchStripe(false);
  await assert.rejects(w.engine.settleMatchWithout(w.pool, 'a', [w.off[0]]), /match_rail_unavailable/);
  assert.equal(w.match(), undefined);
  w.switchStripe(true);
  assert.equal((await w.engine.settleMatchWithout(w.pool, 'a', [w.off[0]])).amount_cents, 2000);
});

test('U3: the amounts respect the cap in the order pledges started, and a match of nothing is recorded, not charged', async () => {
  const w = await heldWorld({ cap: 2500, off: [1000], on: [2000] });
  w.switchPaypal(false);
  await w.ship();
  const held = w.engine.heldUpMatch(w.pool, 'a')!;
  assert.deepEqual([held.matchCents, held.withThemCents], [2000, 2500], 'with it the cap would have been reached');
  const none = await heldWorld({ on: [] });
  none.switchPaypal(false);
  await none.ship();
  assert.deepEqual([none.engine.heldUpMatch(none.pool, 'a')!.matchCents, none.engine.heldUpMatch(none.pool, 'a')!.withThemCents], [0, 1000]);
  const m = await none.engine.settleMatchWithout(none.pool, 'a', none.off);
  assert.deepEqual([m.status, m.amount_cents, m.last_error], ['released', 0, 'nothing_to_match']);
});
