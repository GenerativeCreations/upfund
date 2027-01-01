import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, policy as defaults, type PledgeNotice } from '../src/core';
import { followingClock, memoryRail, memoryStore, singleRail, testSettings, type Policy } from './core-fakes';

// The four undecided lifecycle rules. First: today's answers are pinned, so changing one in
// src/core/policy.ts is a visible decision. Then each rule's behaviour, including the
// alternatives, runs against the engine with an in-memory store (no server, no database).

test('pinned defaults (change these only with the owner’s decision)', () => {
  assert.equal(defaults.FUNDER_CANCEL, 'before_charge');
  assert.equal(defaults.DEADLINE_EXTENSION, 'keep_and_notify');
  assert.equal(defaults.LATE_SHIP_CHARGES, false);
  assert.equal(defaults.GOAL_ALL_OR_NOTHING, false);
});

const DAY = 86_400_000;
const T0 = new Date('2026-10-01T12:00:00Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY);

function world(policy: Partial<Policy> = {}) {
  const store = memoryStore();
  const provider = memoryRail(store);
  const notices: PledgeNotice[] = [];
  // The engine's clock is the test's: webhooks happen at the time of the test's last call.
  const time = followingClock(T0);
  const engine = time.follow(
    createEngine({
      store,
      rails: singleRail(provider.rail),
      settings: testSettings(policy),
      notifier: { send: async (n) => (notices.push(n), { delivered: true }) },
      clock: time.clock,
    }),
  );
  provider.attach(engine);
  const flush = async () => {
    while (provider.webhooks.length) await provider.webhooks.shift()!.run();
  };
  let n = 0;
  const feature = (goalCents = 5000, days = 30) => {
    const id = `f${++n}`;
    store.features.set(id, { id, title: `Feature ${n}`, status: 'roadmap', hidden: false, goal_cents: null, deadline_at: null });
    engine.acceptFeature(id, { goalCents, days, now: T0 });
    return id;
  };
  const pledge = async (featureId: string, cents: number, behavior: 'ok' | 'auth' | 'decline' = 'ok', now = T0) => {
    const r = await engine.startPledge({ featureId, amountCents: cents, successUrl: () => 'https://x/ok', cancelUrl: () => 'https://x/no', now });
    provider.completeCheckout(store.getPledge(r.pledgeId)!.checkout_ref!, behavior);
    await flush();
    return r;
  };
  return { store, provider, engine, notices, flush, feature, pledge };
}

test('rule 1, funder cancels: before the charge, one call, released and never charged', async () => {
  const w = world();
  const f = w.feature();
  const a = await w.pledge(f, 1000);
  const b = await w.pledge(f, 2000);
  await assert.rejects(w.engine.cancelPledge(a.pledgeId, 'wrong-token', at(1)), /pledge_not_found/);
  assert.equal(await w.engine.cancelPledge(a.pledgeId, a.manageToken, at(1)), 'released');
  assert.equal(w.store.getPledge(a.pledgeId)!.status, 'released');
  assert.equal(w.provider.methods.get(w.store.getPledge(a.pledgeId)!.payment_method_ref!)!.attached, false, 'card detached');

  await w.engine.shipFeature(f, 'https://example.com/r', at(2));
  await w.flush();
  assert.equal(w.provider.paymentsFor(a.pledgeId), 0, 'the canceled pledge was never charged');
  assert.equal(w.provider.paymentsFor(b.pledgeId), 1);
  // After the charge, cancel is too late.
  await assert.rejects(w.engine.cancelPledge(b.pledgeId, b.manageToken, at(3)), /too_late/);
});

test('rule 1 alternative: FUNDER_CANCEL = never', async () => {
  const w = world({ FUNDER_CANCEL: 'never' });
  const a = await w.pledge(w.feature(), 1000);
  await assert.rejects(w.engine.cancelPledge(a.pledgeId, a.manageToken), /cancel_not_allowed/);
});

test('rule 2, deadline extension: funders notified with a cancel link; pledges stay under the new date', async () => {
  const w = world();
  const f = w.feature(5000, 30); // deadline T0+30
  const a = await w.pledge(f, 1500);
  const r = await w.engine.extendDeadline(f, { days: 20, manageUrl: (p) => `https://up/manage?pledge=${p.id}&t=${w.engine.manageToken(p.id)}`, now: at(10) });
  assert.equal(r.notified, 1);
  assert.equal(r.deadline_at, '2026-11-20T12:00:00Z');
  assert.equal(w.notices.length, 1);
  assert.equal(w.notices[0].pledgeId, a.pledgeId);
  assert.match(w.notices[0].manageUrl, new RegExp(`t=${a.manageToken}$`));
  assert.equal(w.store.getPledge(a.pledgeId)!.deadline_at, r.deadline_at);
  // Ships after the ORIGINAL deadline but before the new one: charged (they were told, and kept it).
  await w.engine.shipFeature(f, 'https://example.com/r', at(40));
  await w.flush();
  assert.equal(w.provider.paymentsFor(a.pledgeId), 1);
});

test('rule 2 alternatives: release_all and forbid', async () => {
  const w = world({ DEADLINE_EXTENSION: 'release_all' });
  const f = w.feature();
  const a = await w.pledge(f, 1500);
  const r = await w.engine.extendDeadline(f, { days: 10, manageUrl: () => '', now: at(1) });
  assert.equal(r.released, 1);
  assert.equal(w.store.getPledge(a.pledgeId)!.status, 'released');

  const x = world({ DEADLINE_EXTENSION: 'forbid' });
  await assert.rejects(x.engine.extendDeadline(x.feature(), { days: 10, manageUrl: () => '', now: at(1) }), /extension_not_allowed/);
});

test('rule 3, shipped after the deadline: released pledges are never charged; a late ship charges nobody', async () => {
  // (a) the sweep ran: the request expired and released its pledges. Endings are final, so it
  // can't be re-opened by shipping it, and nothing is charged.
  const w = world();
  const f = w.feature(5000, 30);
  const a = await w.pledge(f, 1000);
  await w.engine.sweep(at(31));
  assert.equal(w.store.getFeature(f)!.status, 'expired');
  await assert.rejects(w.engine.shipFeature(f, 'https://example.com/late', at(35)), /not_shippable/);
  await w.flush();
  assert.equal(w.store.getFeature(f)!.status, 'expired');
  assert.equal(w.provider.paymentsFor(a.pledgeId), 0);
  assert.equal(w.provider.calls.length, 0, 'the provider was never even asked');

  // (b) the sweep did NOT run before the late ship: the pledge is released at ship time.
  const v = world();
  const g = v.feature(5000, 30);
  const b = await v.pledge(g, 1000);
  const r = await v.engine.shipFeature(g, 'https://example.com/late', at(33));
  await v.flush();
  assert.equal(r.late, true);
  assert.equal(r.released, 1);
  assert.equal(v.store.getPledge(b.pledgeId)!.status, 'released');
  assert.equal(v.store.getPledge(b.pledgeId)!.last_error, 'shipped_after_pledge_deadline');
  assert.equal(v.provider.calls.length, 0);
});

test('rule 3 alternative: LATE_SHIP_CHARGES = true charges pledges not yet released (and still never expired ones)', async () => {
  const w = world({ LATE_SHIP_CHARGES: true });
  const f = w.feature(5000, 30);
  const a = await w.pledge(f, 1000);
  await w.engine.shipFeature(f, 'https://example.com/late', at(33)); // sweep never ran
  await w.flush();
  assert.equal(w.provider.paymentsFor(a.pledgeId), 1);

  const g = w.feature(5000, 30);
  const b = await w.pledge(g, 1000);
  await w.engine.sweep(at(31)); // expired and released first
  await assert.rejects(w.engine.shipFeature(g, 'https://example.com/late', at(33)), /not_shippable/);
  await w.flush();
  assert.equal(w.provider.paymentsFor(b.pledgeId), 0);
});

test('rule 4, goal not reached: shipping still charges every pledge', async () => {
  const w = world();
  const f = w.feature(100_000); // $1,000 goal
  const a = await w.pledge(f, 500);
  await w.engine.shipFeature(f, 'https://example.com/r', at(5));
  await w.flush();
  assert.equal(w.provider.paymentsFor(a.pledgeId), 1);
});

test('rule 4 alternative: GOAL_ALL_OR_NOTHING = true releases below the goal', async () => {
  const w = world({ GOAL_ALL_OR_NOTHING: true });
  const f = w.feature(100_000);
  const a = await w.pledge(f, 500);
  const r = await w.engine.shipFeature(f, 'https://example.com/r', at(5));
  assert.equal(r.released, 1);
  assert.equal(w.provider.calls.length, 0);
  assert.equal(w.store.getPledge(a.pledgeId)!.status, 'released');
});
