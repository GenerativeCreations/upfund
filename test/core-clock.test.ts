import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/core';
import { followingClock, memoryRail, memoryStore, singleRail, testSettings } from './core-fakes';

// The money engine's outcomes must not depend on the date the suite runs on. Until 2026-11 they
// did: the core tests pin T0 = 2026-10-01, but provider webhooks carried no time, so the engine
// read the real clock, saw deadlines in the past and released pledges. The engine now takes one
// clock (EngineDeps.clock) and the fixtures pass theirs. This guard runs one scenario that touches
// every deadline and window (charge, release, expiry, the undo window, a pay link's due date)
// twice: once as is, once with the system clock faked five years ahead. The outcome must match.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Everything here is built inside, so under a faked Date every Date is the faked kind. */
async function scenario() {
  const T0 = new Date('2026-10-01T12:00:00Z');
  const at = (ms: number) => new Date(T0.getTime() + ms);
  const store = memoryStore();
  const provider = memoryRail(store);
  const time = followingClock(T0);
  const engine = time.follow(createEngine({ store, rails: singleRail(provider.rail), settings: testSettings({}, { shipUndoMs: HOUR, payLinkDays: 7 }), clock: time.clock }));
  provider.attach(engine);
  const flush = async () => {
    while (provider.webhooks.length) await provider.webhooks.shift()!.run();
  };
  const feature = (id: string, days: number) => {
    store.features.set(id, { id, title: id, status: 'roadmap', hidden: false, goal_cents: null, deadline_at: null });
    engine.acceptFeature(id, { goalCents: 5000, days, now: T0 });
  };
  const pledge = async (featureId: string, behavior: 'ok' | 'auth', now: Date) => {
    const r = await engine.startPledge({ featureId, amountCents: 1500, successUrl: () => '', cancelUrl: () => '', now });
    provider.completeCheckout(store.getPledge(r.pledgeId)!.checkout_ref!, behavior);
    await flush(); // the "saved" webhook carries no time: it lands at `now`, via the engine's clock
    return r;
  };

  feature('ships', 30);
  feature('lapses', 14);
  const a = await pledge('ships', 'ok', at(1 * HOUR));
  const b = await pledge('ships', 'auth', at(2 * HOUR));
  const c = await pledge('ships', 'ok', at(3 * HOUR));
  const d = await pledge('lapses', 'ok', at(4 * HOUR));
  await engine.cancelPledge(c.pledgeId, c.manageToken, at(1 * DAY)); // rule 1: released, never charged

  // Ship inside the deadline, take it back inside the undo window, ship again, let the window close.
  await engine.shipFeature('ships', 'https://example.com/r1', at(2 * DAY));
  engine.undoShip('ships', at(2 * DAY + 10 * 60_000));
  await engine.shipFeature('ships', 'https://example.com/r2', at(3 * DAY));
  const inWindow = store.getPledge(a.pledgeId)!.status;
  await engine.sweep(at(3 * DAY + 2 * HOUR)); // window closed: charges run; b needs its funder
  await flush();
  await engine.sweep(at(5 * DAY)); // b's pay link is still inside its 7 days
  const bMid = store.getPledge(b.pledgeId)!.status;
  await engine.sweep(at(11 * DAY)); // past b's pay-link due date: unpaid
  await engine.sweep(at(15 * DAY)); // past "lapses"' deadline: expired, d released

  const pledges = [a, b, c, d].map((r) => {
    const p = store.getPledge(r.pledgeId)!;
    return { status: p.status, deadline: p.deadline_at, activated: p.activated_at, closed: p.closed_at, due: p.pay_link_due_at, error: p.last_error };
  });
  const features = ['ships', 'lapses'].map((id) => {
    const f = store.getFeature(id)!;
    return { status: f.status, deadline: f.deadline_at, shipped: f.shipped_at, chargeAfter: f.charge_after ?? null, closed: f.closed_at ?? null };
  });
  return { inWindow, bMid, pledges, features, payments: [a, b, c, d].map((r) => provider.paymentsFor(r.pledgeId)) };
}

/** Run `fn` with `new Date()` and `Date.now()` answering `fakeNow`; dated constructors unchanged. */
async function withSystemDate<T>(fakeNow: number, fn: () => Promise<T>): Promise<T> {
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length) super(...(args as [string]));
      else super(fakeNow);
    }
    static now() {
      return fakeNow;
    }
  }
  globalThis.Date = FakeDate as DateConstructor;
  try {
    return await fn();
  } finally {
    globalThis.Date = RealDate;
  }
}

test('the money engine’s outcomes are the same whatever the system date (five years on)', async () => {
  const today = await scenario();
  // Not vacuous: the scenario reaches every ending it is meant to.
  assert.equal(today.inWindow, 'active', 'nothing is charged inside the undo window');
  assert.equal(today.bMid, 'action_required', 'a failed charge waits for its funder until the pay link is due');
  assert.deepEqual(
    today.pledges.map((p) => p.status),
    ['collected', 'unpaid', 'released', 'released'],
  );
  assert.deepEqual(today.features.map((f) => f.status), ['shipped', 'expired']);
  assert.deepEqual(today.payments, [1, 0, 0, 0]);

  const fiveYearsOn = Date.parse('2031-10-01T12:00:00Z');
  const later = await withSystemDate(fiveYearsOn, async () => {
    assert.equal(new Date().getUTCFullYear(), 2031, 'the system clock really is faked');
    return scenario();
  });
  assert.deepEqual(later, today, 'identical outcomes, timestamps included');
});

test('without a clock of its own the engine reads the system clock, once per operation (the server’s case)', async () => {
  // The production engine (src/pledges) passes no clock: a webhook is judged at the real time it
  // arrives. Faked to after the deadline, the same saved card is released, not activated.
  const out = await withSystemDate(Date.parse('2031-10-01T12:00:00Z'), async () => {
    const T0 = new Date('2026-10-01T12:00:00Z');
    const store = memoryStore();
    const provider = memoryRail(store);
    const engine = createEngine({ store, rails: singleRail(provider.rail), settings: testSettings() });
    provider.attach(engine);
    store.features.set('f', { id: 'f', title: 'f', status: 'roadmap', hidden: false, goal_cents: null, deadline_at: null });
    engine.acceptFeature('f', { goalCents: 5000, days: 30, now: T0 });
    const r = await engine.startPledge({ featureId: 'f', amountCents: 1500, successUrl: () => '', cancelUrl: () => '', now: T0 });
    provider.completeCheckout(store.getPledge(r.pledgeId)!.checkout_ref!, 'ok');
    while (provider.webhooks.length) await provider.webhooks.shift()!.run();
    return store.getPledge(r.pledgeId)!;
  });
  assert.equal(out.status, 'released');
  assert.equal(out.last_error, 'closed_before_saved');
  assert.equal(out.closed_at, '2031-10-01T12:00:00Z', 'the one instant the operation read');
});
