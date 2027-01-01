import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, DEFAULT_SETTINGS, type EngineSettings } from '../src/core';
import { followingClock, memoryRail, memoryStore, singleRail } from './core-fakes';

// The funding settings a project owns: modes, the deadline range, the ship undo window, and terms
// frozen at acceptance. Engine only, in memory.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = new Date('2026-10-01T12:00:00Z');
const at = (ms: number) => new Date(T0.getTime() + ms);

function world(overrides: Partial<EngineSettings> = {}) {
  let project: EngineSettings = { ...DEFAULT_SETTINGS, ...overrides };
  const store = memoryStore();
  const provider = memoryRail(store);
  // The engine's clock is the test's: webhooks happen at the time of the test's last call.
  const time = followingClock(T0);
  const engine = time.follow(createEngine({ store, rails: singleRail(provider.rail), settings: () => project, clock: time.clock }));
  provider.attach(engine);
  const flush = async () => {
    while (provider.webhooks.length) await provider.webhooks.shift()!.run();
  };
  let n = 0;
  const request = (status: 'staged' | 'roadmap' = 'roadmap') => {
    const id = `f${++n}`;
    store.features.set(id, { id, title: `Feature ${n}`, body: 'the spec', status, hidden: false, goal_cents: null, deadline_at: null });
    return id;
  };
  const pledge = async (featureId: string, cents: number, now = T0) => {
    const r = await engine.startPledge({ featureId, amountCents: cents, successUrl: () => '', cancelUrl: () => '', now });
    provider.completeCheckout(store.getPledge(r.pledgeId)!.checkout_ref!, 'ok');
    await flush();
    return r;
  };
  return { store, provider, engine, flush, request, pledge, set: (s: Partial<EngineSettings>) => (project = { ...project, ...s }) };
}

test('defaults: funding mode both, a 90-day deadline inside 14–365, a $5 minimum, a one-hour undo window', () => {
  assert.equal(DEFAULT_SETTINGS.fundingMode, 'both');
  assert.deepEqual([DEFAULT_SETTINGS.defaultDeadlineDays, DEFAULT_SETTINGS.minDeadlineDays, DEFAULT_SETTINGS.maxDeadlineDays], [90, 14, 365]);
  assert.equal(DEFAULT_SETTINGS.pledgeMinCents, 500);
  assert.equal(DEFAULT_SETTINGS.shipUndoMs, HOUR);
});

test('the deadline: 90 days by default, 14–365 per item, and a project can refuse per-item deadlines', () => {
  const w = world();
  const f = w.engine.acceptFeature(w.request(), { goalCents: 5000, now: T0 });
  assert.equal(f.deadline_at, '2026-12-30T12:00:00Z');
  assert.throws(() => w.engine.acceptFeature(w.request(), { goalCents: 5000, days: 13, now: T0 }), /days_out_of_range/);
  assert.throws(() => w.engine.acceptFeature(w.request(), { goalCents: 5000, days: 366, now: T0 }), /days_out_of_range/);
  w.engine.acceptFeature(w.request(), { goalCents: 5000, days: 14, now: T0 });
  w.set({ allowPerItemDeadline: false });
  assert.throws(() => w.engine.acceptFeature(w.request(), { goalCents: 5000, days: 30, now: T0 }), /per_item_deadline_off/);
});

test('funding modes: support-only and none take no prices and no pledges; both and pledges do', async () => {
  for (const mode of ['support', 'none'] as const) {
    const w = world({ fundingMode: mode });
    assert.throws(() => w.engine.acceptFeature(w.request(), { goalCents: 5000, now: T0 }), /pledges_off_in_this_funding_mode/);
  }
  const w = world();
  const f = w.request();
  w.engine.acceptFeature(f, { goalCents: 5000, now: T0 });
  w.set({ fundingMode: 'support' }); // a switch with nothing live: new pledges stop
  await assert.rejects(w.engine.startPledge({ featureId: f, amountCents: 1000, successUrl: () => '', cancelUrl: () => '', now: T0 }), /pledges_off_in_this_funding_mode/);
});

test('accept works on a staged request in one step (promoted and accepted)', () => {
  const w = world();
  assert.equal(w.engine.acceptFeature(w.request('staged'), { goalCents: 5000, now: T0 }).status, 'accepted');
});

test('terms are frozen at acceptance: later project changes never reach a pledged request', async () => {
  const w = world({ shipUndoMs: 0 });
  const f = w.request();
  const accepted = w.engine.acceptFeature(f, { goalCents: 5000, days: 30, now: T0 });
  assert.deepEqual(accepted.terms, { funderCancel: 'before_charge', deadlineExtension: 'keep_and_notify', lateShipCharges: false, goalAllOrNothing: false, goalCountsPromises: true, payLinkDays: 7, title: 'Feature 1', body: 'the spec' });
  const p = await w.pledge(f, 1000);
  // The maintainer tightens everything afterwards.
  w.set({ funderCancel: 'never', deadlineExtension: 'forbid', goalAllOrNothing: true, payLinkDays: 3 });
  assert.equal(await w.engine.cancelPledge(p.pledgeId, p.manageToken, at(DAY)), 'released', 'still cancellable, as agreed');
  const q = await w.pledge(f, 1000, at(DAY));
  await w.engine.extendDeadline(f, { days: 5, manageUrl: () => '', now: at(2 * DAY) }); // still allowed, as agreed
  const r = await w.engine.shipFeature(f, 'https://example.com/v1', at(3 * DAY));
  assert.equal(r.submitted, 1, 'the goal is still a price signal for this request (1000 < 5000 charges anyway)');
  await w.flush();
  assert.equal(w.store.getPledge(q.pledgeId)!.status, 'collected');
  // A request accepted after the change gets the new terms.
  assert.equal(w.engine.acceptFeature(w.request(), { goalCents: 5000, now: T0 }).terms!.funderCancel, 'never');
});

test('re-pricing closes checkouts started under the old terms, even if they complete later', async () => {
  const w = world();
  const f = w.request();
  w.engine.acceptFeature(f, { goalCents: 5000, days: 30, now: T0 });
  const r = await w.engine.startPledge({ featureId: f, amountCents: 1000, successUrl: () => '', cancelUrl: () => '', now: T0 });
  w.engine.acceptFeature(f, { goalCents: 9000, days: 30, now: T0 }); // same deadline, new price
  w.provider.completeCheckout(w.store.getPledge(r.pledgeId)!.checkout_ref!, 'ok');
  await w.flush();
  assert.equal(w.store.getPledge(r.pledgeId)!.status, 'canceled');
  assert.equal(w.store.getPledge(r.pledgeId)!.last_error, 'terms_changed');
});

test('the ship undo window: nothing is charged inside it; undo takes the ship back; the sweep charges after it', async () => {
  const w = world(); // one hour
  const f = w.request();
  w.engine.acceptFeature(f, { goalCents: 5000, days: 30, now: T0 });
  const p = await w.pledge(f, 2000);
  const shipped = await w.engine.shipFeature(f, 'https://example.com/wrong', at(DAY));
  assert.equal(shipped.submitted, 0);
  assert.equal(shipped.charge_after, '2026-10-02T13:00:00Z');
  assert.equal(w.store.getFeature(f)!.status, 'shipping');
  assert.equal((await w.engine.sweep(at(DAY + HOUR / 2))).expired, 0);
  assert.equal(w.provider.calls.length, 0, 'no charge inside the window');

  const undone = w.engine.undoShip(f, at(DAY + HOUR / 2));
  assert.deepEqual([undone.status, undone.shipped_at, undone.ship_url], ['accepted', null, null]);
  assert.equal(w.store.getPledge(p.pledgeId)!.status, 'active', 'the pledge is untouched');

  await w.engine.shipFeature(f, 'https://example.com/right', at(2 * DAY));
  assert.throws(() => w.engine.undoShip(f, at(2 * DAY + HOUR)), /undo_window_closed/);
  await w.engine.sweep(at(2 * DAY + HOUR));
  await w.flush();
  assert.equal(w.store.getFeature(f)!.status, 'shipped');
  assert.equal(w.store.getPledge(p.pledgeId)!.status, 'collected');
  assert.equal(w.provider.calls.length, 1);
});

test('a ship undone after the deadline passed leaves the request to expire, uncharged', async () => {
  const w = world();
  const f = w.request();
  w.engine.acceptFeature(f, { goalCents: 5000, days: 14, now: T0 });
  const p = await w.pledge(f, 2000);
  await w.engine.shipFeature(f, 'https://example.com/v1', at(14 * DAY - HOUR / 2)); // on time
  w.engine.undoShip(f, at(14 * DAY + HOUR / 4)); // past the deadline now
  await w.engine.sweep(at(14 * DAY + HOUR));
  assert.equal(w.store.getFeature(f)!.status, 'expired');
  assert.equal(w.store.getPledge(p.pledgeId)!.status, 'released');
  assert.equal(w.provider.calls.length, 0);
});

test('merging: never a priced request; a merge is final', () => {
  const w = world();
  const priced = w.request();
  w.engine.acceptFeature(priced, { goalCents: 5000, now: T0 });
  assert.throws(() => w.engine.mergeFeature(priced, T0), /priced_decline_instead/);
  const dup = w.request('staged');
  w.engine.mergeFeature(dup, T0);
  assert.equal(w.store.getFeature(dup)!.status, 'merged');
  assert.throws(() => w.engine.acceptFeature(dup, { goalCents: 5000, now: T0 }), /not_open/);
  assert.throws(() => w.engine.mergeFeature(dup, T0), /already_merged/);
});

test('letting a card go: the reason a pledge is over is kept, and the other mode’s provider is never asked', async () => {
  const saved = async () => {
    const w = world({ shipUndoMs: 0 });
    const id = w.request();
    w.engine.acceptFeature(id, { goalCents: 5000, now: T0 });
    const p = await w.pledge(id, 1000);
    const asked: string[] = [];
    w.provider.rail.release = async (x) => (asked.push(x.paymentMethodRef), Promise.reject(new Error('No such payment method')));
    return { w, id, asked, row: () => w.store.getPledge(p.pledgeId)! };
  };
  // A test pledge, and the server now runs on live keys.
  const t = await saved();
  assert.equal(t.row().livemode, 0);
  t.w.provider.setLive(true);
  await t.w.engine.shipFeature(t.id, 'https://example.com/r', T0);
  assert.deepEqual([t.row().status, t.row().last_error, t.asked], ['released', 'mode_mismatch', []]);
  // The provider refuses: the reason first, then the refusal.
  const r = await saved();
  await r.w.engine.closeFeature(r.id, 'declined', null, T0);
  assert.deepEqual([r.row().status, r.row().last_error, r.asked.length], ['released', 'declined; release_error: No such payment method', 1]);
});

test('manage links: derived, not stored; a wrong one opens nothing', async () => {
  const w = world();
  const f = w.request();
  w.engine.acceptFeature(f, { goalCents: 5000, now: T0 });
  const p = await w.pledge(f, 1000);
  assert.equal(p.manageToken, w.engine.manageToken(p.pledgeId));
  assert.ok(!JSON.stringify(w.store.getPledge(p.pledgeId)).includes(p.manageToken), 'the pledge record holds no link secret');
  await assert.rejects(w.engine.cancelPledge(p.pledgeId, `${p.manageToken}x`, T0), /pledge_not_found/);
});

test('L9: a partial refund leaves the pledge collected, marked with what was refunded', async () => {
  const w = world({ shipUndoMs: 0 });
  const f = w.request();
  w.engine.acceptFeature(f, { goalCents: 5000, now: T0 });
  const p = await w.pledge(f, 2000);
  await w.engine.shipFeature(f, 'https://example.com/v1', at(DAY));
  await w.flush();
  const paid = w.store.getPledge(p.pledgeId)!;
  assert.equal(paid.status, 'collected');
  assert.equal(w.engine.onPartialRefund({ rail: 'stripe', paymentRef: paid.payment_ref!, refundedCents: 500 }), true);
  assert.deepEqual([w.store.getPledge(p.pledgeId)!.status, w.store.getPledge(p.pledgeId)!.last_error], ['collected', 'partially_refunded: 500']);
});

test('a card charge that succeeds after its pledge lapsed is noted, never silent; the pledge stays lapsed', async () => {
  const w = world({ shipUndoMs: 0 });
  const f = w.request();
  w.engine.acceptFeature(f, { goalCents: 5000, now: T0 });
  const { pledgeId } = await w.engine.startPledge({ featureId: f, amountCents: 2000, successUrl: () => '', cancelUrl: () => '', now: T0 });
  w.provider.completeCheckout(w.store.getPledge(pledgeId)!.checkout_ref!, 'decline');
  await w.flush();
  await w.engine.shipFeature(f, 'https://example.com/v1', at(DAY));
  await w.flush();
  await w.engine.sweep(at(30 * DAY));
  assert.equal(w.store.getPledge(pledgeId)!.status, 'unpaid');
  const late = () => w.engine.onChargeSucceeded({ rail: 'stripe', pledgeId, paymentRef: 'pi_late', now: at(31 * DAY) });
  assert.equal(await late(), false);
  assert.deepEqual([w.store.getPledge(pledgeId)!.status, w.store.getPledge(pledgeId)!.last_error], ['unpaid', 'paid_after_release: pi_late (refund it)']);
  assert.equal(await late(), false, 'heard twice: the same note');
  assert.equal(w.store.getPledge(pledgeId)!.last_error, 'paid_after_release: pi_late (refund it)');
  // Another rail's event about this pledge says nothing about its money.
  w.store.updatePledge(pledgeId, {}, { last_error: null });
  await w.engine.onChargeSucceeded({ rail: 'other', pledgeId, paymentRef: 'x', now: at(31 * DAY) });
  assert.equal(w.store.getPledge(pledgeId)!.last_error, null);
});
