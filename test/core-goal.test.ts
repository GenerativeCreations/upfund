import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, type RailSource } from '../src/core';
import { companyConsent, pledgeConsent } from '../src/core/terms';
import { memoryRail, memoryStore, testSettings } from './core-fakes';

const T0 = new Date('2026-10-01T00:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function world(o: { allOrNothing?: boolean; shipUndoMs?: number; live?: boolean } = {}) {
  let now = T0;
  const store = memoryStore();
  const provider = memoryRail(store, { clock: () => now, live: o.live });
  const settings = testSettings({ GOAL_ALL_OR_NOTHING: o.allOrNothing ?? true }, { companyPledges: true, companyMinCents: 100, companyMaxCents: 100_000, shipUndoMs: o.shipUndoMs ?? 0 });
  let delivered = true;
  // Two payment methods with the same provider behind them; `on` says which ones this server has keys for.
  let on = ['stripe', 'paypal'];
  const paypal = memoryRail(store, { clock: () => now, live: o.live });
  paypal.rail.name = 'paypal';
  const ready = () => [provider.rail, paypal.rail].filter((r) => on.includes(r.name));
  const rails: RailSource = { pick: (name) => (name ? ready().find((r) => r.name === name) : ready()[0]), byName: (name) => ready().find((r) => r.name === name) };
  const engine = createEngine({ store, rails, settings, clock: () => now, notifier: { send: async () => ({ delivered }) } });
  provider.attach(engine);
  paypal.attach(engine);
  store.features.set('f', { id: 'f', title: 'F', status: 'roadmap', hidden: false, goal_cents: null, deadline_at: null });
  engine.acceptFeature('f', { goalCents: 10_000, days: 30 });
  const drain = async () => {
    for (const x of [provider, paypal]) while (x.webhooks.length) await x.webhooks.shift()!.run();
  };
  const card = async (cents: number, rail = 'stripe') => {
    const r = await engine.startPledge({ featureId: 'f', amountCents: cents, rail, successUrl: () => '', cancelUrl: () => '' });
    (rail === 'paypal' ? paypal : provider).completeCheckout(store.getPledge(r.pledgeId)!.checkout_ref!, 'ok');
    await drain();
    return r;
  };
  const promise = (cents: number, accepted = true) => {
    const r = engine.startCompanyPledge({ featureId: 'f', amountCents: cents, email: 'ap@example.test' });
    store.billing.set(r.pledgeId, { name: 'Co', email: 'ap@example.test', poNumber: null, reference: null, address: null, taxId: null, revision: 0 });
    if (accepted) engine.acceptCompanyPledge(r.pledgeId);
    return r;
  };
  const ship = async (at = new Date(T0.getTime() + DAY)) => {
    now = at;
    await engine.shipFeature('f', 'https://example.com/r');
    await drain();
  };
  /** The item as it was priced before the rule: its frozen terms don't mention promises. */
  const pricedBefore = () => {
    const { goalCountsPromises: _, ...terms } = store.features.get('f')!.terms!;
    store.features.set('f', { ...store.features.get('f')!, terms });
  };
  const status = (r: { pledgeId: string }) => store.getPledge(r.pledgeId)!.status;
  return { store, provider, paypal, keys: (...names: string[]) => (on = names), engine, card, promise, ship, drain, status, pricedBefore, at: (d: Date) => (now = d), undelivered: () => (delivered = false) };
}

test('accepted promises alone reach the goal: they are invoiced', async () => {
  const w = world();
  const [a, b] = [w.promise(6000), w.promise(4000)];
  await w.ship();
  assert.deepEqual([w.status(a), w.status(b)], ['invoiced', 'invoiced']);
});

test('promises and cards reach it together: every card is charged once and the promise invoiced', async () => {
  const w = world();
  const c = await w.card(2500);
  const p = w.promise(7500);
  await w.ship();
  assert.deepEqual([w.status(c), w.status(p)], ['collected', 'invoiced']);
  assert.equal(w.provider.paymentsFor(c.pledgeId), 1);
});

test('one cent short with promises counted: everyone is released, nobody charged or invoiced', async () => {
  const w = world();
  const c = await w.card(2500);
  const p = w.promise(7499);
  await w.ship();
  assert.deepEqual([w.status(c), w.status(p)], ['released', 'released']);
  assert.equal(w.provider.calls.length, 0);
  assert.equal(w.provider.companyInvoices.size, 0);
});

test('a promise the maintainer never accepted does not count', async () => {
  const w = world();
  const c = await w.card(2500);
  const p = w.promise(7500, false);
  await w.ship();
  assert.deepEqual([w.status(c), w.status(p)], ['released', 'released']);
});

test('a promise withdrawn before the ship, or inside its undo window, does not count', async () => {
  const w = world();
  const c = await w.card(2500);
  const p = w.promise(7500);
  await w.engine.cancelPledge(p.pledgeId, p.manageToken);
  await w.ship();
  assert.equal(w.status(c), 'released');

  const v = world({ shipUndoMs: HOUR });
  const c2 = await v.card(2500);
  const p2 = v.promise(7500);
  await v.ship();
  assert.equal(v.status(c2), 'active', 'inside the undo window');
  await v.engine.cancelPledge(p2.pledgeId, p2.manageToken);
  await v.engine.sweep(new Date(T0.getTime() + DAY + 2 * HOUR));
  assert.equal(v.status(c2), 'released');
  assert.equal(v.provider.calls.length, 0);
});

test('a promise whose own deadline passed before the ship does not count (its company never heard of the extension)', async () => {
  const w = world({ shipUndoMs: HOUR });
  const p = w.promise(7500);
  w.at(new Date(T0.getTime() + 5 * DAY));
  w.undelivered();
  await w.engine.extendDeadline('f', { days: 10, manageUrl: () => '' });
  const c = await w.card(2500); // pledged under the new deadline
  // Shipped after the promise's own deadline, before the sweep released it.
  await w.ship(new Date(T0.getTime() + 32 * DAY));
  await w.engine.sweep(new Date(T0.getTime() + 32 * DAY + 2 * HOUR));
  assert.deepEqual([w.status(c), w.status(p)], ['released', 'released']);
  assert.equal(w.provider.calls.length, 0, 'no card is charged on the strength of a promise that is over');
});

test('a card pledge whose own deadline passed before the ship does not count either; on an item priced before the rule it still does', async () => {
  for (const before of [false, true]) {
    const w = world({ shipUndoMs: HOUR });
    if (before) w.pricedBefore();
    const lapsed = await w.card(7500);
    w.at(new Date(T0.getTime() + 5 * DAY));
    w.undelivered();
    await w.engine.extendDeadline('f', { days: 10, manageUrl: () => '' });
    const c = await w.card(2500); // pledged under the new deadline
    await w.ship(new Date(T0.getTime() + 32 * DAY));
    await w.engine.sweep(new Date(T0.getTime() + 32 * DAY + 2 * HOUR));
    await w.drain();
    // Its funder is never charged either way; what changes is whether the others are, on the strength of it.
    assert.deepEqual([w.status(lapsed), w.status(c)], ['released', before ? 'collected' : 'released'], before ? 'priced before' : 'priced now');
  }
});

test('nothing changes at a missed deadline: every pledge and promise is released, goal reached or not', async () => {
  const w = world();
  const c = await w.card(2500);
  const p = w.promise(7500);
  await w.engine.sweep(new Date(T0.getTime() + 31 * DAY));
  assert.deepEqual([w.status(c), w.status(p)], ['released', 'released']);
});

test('an item priced before the rule keeps it: promises that cover the price still release every card', async () => {
  const w = world();
  w.pricedBefore();
  const c = await w.card(2500);
  const p = w.promise(50_000);
  await w.ship();
  assert.deepEqual([w.status(c), w.status(p)], ['released', 'released']);
  // The same for a row from before terms were kept at all, whatever the settings say now.
  const v = world();
  v.store.features.set('f', { ...v.store.features.get('f')!, terms: null });
  const c2 = await v.card(2500);
  v.promise(50_000);
  await v.ship();
  assert.equal(v.status(c2), 'released');
});

test('settling again once money has arrived never releases the rest', async () => {
  const w = world();
  const [a, b, p] = [await w.card(2500), await w.card(2500), w.promise(5000)];
  await w.ship();
  const slow = await (async () => {
    // One more card row still to charge, as a second settle would find it mid-run.
    const row = w.store.getPledge(b.pledgeId)!;
    w.store.pledges.set('late', { ...row, id: 'late', status: 'active', payment_ref: null, charge_attempted_at: null });
    return { pledgeId: 'late' };
  })();
  await w.engine.settleShip('f');
  assert.deepEqual([w.status(a), w.status(p)], ['collected', 'invoiced']);
  assert.notEqual(w.status(slow), 'released');
});

test('the consent says which rule applies, and only on an all-or-nothing item', async () => {
  const w = world();
  const c = await w.card(2500);
  const p = w.promise(2500);
  assert.match(w.store.getPledge(c.pledgeId)!.consent_text, /all or nothing: if it ships with card pledges and accepted company promises \(paid by invoice after it ships\) together below its \$100 goal, your pledge is released and you are never charged/);
  assert.match(w.store.getPledge(p.pledgeId)!.consent_text, /all or nothing: .*together below its \$100 goal, your promise is released and no invoice is sent/);
  const old = world();
  old.pricedBefore();
  assert.match(old.store.getPledge((await old.card(2500)).pledgeId)!.consent_text, /if it ships with card pledges below its \$100 goal, your pledge is released/);
  assert.match(old.store.getPledge(old.promise(2500).pledgeId)!.consent_text, /if it ships with card pledges below its \$100 goal, your promise is released/);
  const plain = world({ allOrNothing: false });
  assert.doesNotMatch(plain.store.getPledge((await plain.card(2500)).pledgeId)!.consent_text, /all or nothing/);
});

test('the longest card consent still fits the card page (1,200 characters)', () => {
  const goal = { cents: 99_999_999, countsPromises: true };
  const longest = pledgeConsent({ merchant: 'M'.repeat(60), amountCents: 10_000_099, featureTitle: 'x'.repeat(200), deadlineAt: '2026-09-30T00:00:00Z', payLinkDays: 30, goal });
  assert.ok(longest.length <= 1200, String(longest.length));
  assert.match(companyConsent({ merchant: 'M', amountCents: 100, featureTitle: 'x', deadlineAt: '2026-09-30T00:00:00Z', email: 'a@b.test', dueDays: 30, goal }), /all or nothing/);
});

const SHIPPED = new Date(T0.getTime() + DAY);
const after = (days: number) => new Date(SHIPPED.getTime() + days * DAY);

test('goal met, no provider keys at the ship: nobody is released, and once the keys are back everyone is charged once', async () => {
  for (const before of [false, true]) {
    const w = world({ live: true });
    if (before) w.pricedBefore();
    const [a, b, p] = [await w.card(6000), await w.card(4000), w.promise(2000)];
    w.keys();
    await w.ship();
    await w.engine.sweep(after(1));
    assert.deepEqual([w.status(a), w.status(b), w.status(p)], ['active', 'active', 'promised'], before ? 'priced before' : 'priced now');
    assert.equal(w.store.features.get('f')!.ship_outcome, 'charge');
    w.keys('stripe', 'paypal');
    await w.engine.sweep(after(2));
    await w.engine.sweep(after(3));
    await w.drain();
    assert.deepEqual([w.status(a), w.status(b), w.status(p)], ['collected', 'collected', 'invoiced']);
    assert.deepEqual([w.provider.paymentsFor(a.pledgeId), w.provider.paymentsFor(b.pledgeId)], [1, 1]);
  }
});

test('goal met, no keys: it waits exactly as an item without all or nothing does, past every deadline and through a withdrawal', async () => {
  const run = async (allOrNothing: boolean) => {
    const w = world({ live: true, allOrNothing });
    const [a, b, p] = [await w.card(6000), await w.card(4000), w.promise(2000)];
    w.keys();
    await w.ship();
    const seen = () => [a, b, p].map((x) => `${w.status(x)}: ${w.store.getPledge(x.pledgeId)!.last_error}`);
    const log = [seen()];
    // Their own deadline (day 30) passes while the item waits: the ship was in time, so they stay.
    await w.engine.sweep(after(60));
    log.push(seen());
    // A backer may still leave while it waits. The goal was judged at the ship: the others stay.
    await w.engine.cancelPledge(b.pledgeId, b.manageToken);
    await w.engine.sweep(after(61));
    log.push(seen());
    w.keys('stripe', 'paypal');
    await w.engine.sweep(after(62));
    await w.drain();
    log.push(seen());
    return log;
  };
  const got = await run(true);
  assert.deepEqual(got, await run(false));
  assert.deepEqual(got[1], ['active: rail_unavailable', 'active: rail_unavailable', 'promised: rail_unavailable']);
  assert.deepEqual(got[3].map((x) => x.split(':')[0]), ['collected', 'released', 'invoiced']);
});

test('goal missed, no provider keys: everyone is released, as with keys', async () => {
  const w = world({ live: true });
  const [a, p] = [await w.card(6000), w.promise(3999)];
  w.keys();
  await w.ship();
  assert.deepEqual([w.status(a), w.status(p)], ['released', 'released']);
  assert.match(w.store.getPledge(a.pledgeId)!.last_error!, /^goal_not_reached/);
  w.keys('stripe', 'paypal');
  await w.engine.sweep(after(1));
  assert.equal(w.provider.calls.length + w.provider.invoiceCalls.length, 0);
});

test('one payment method has keys and the other has none: the goal counts both, the first is charged now and the other waits', async () => {
  for (const missing of ['paypal', 'stripe']) {
    for (const allOrNothing of [true, false]) {
      const w = world({ live: true, allOrNothing });
      const s = await w.card(6000);
      const p = await w.card(4000, 'paypal');
      const [here, away] = missing === 'paypal' ? [s, p] : [p, s];
      w.keys(missing === 'paypal' ? 'stripe' : 'paypal');
      await w.ship();
      await w.engine.sweep(after(1));
      await w.drain();
      assert.deepEqual([w.status(here), w.status(away)], ['collected', 'active'], `${missing} missing`);
      w.keys('stripe', 'paypal');
      await w.engine.sweep(after(2));
      await w.drain();
      assert.deepEqual([w.status(here), w.status(away)], ['collected', 'collected'], `${missing} back`);
      assert.deepEqual([w.provider.paymentsFor(s.pledgeId), w.paypal.paymentsFor(p.pledgeId)], [1, 1]);
    }
  }
});

test('test pledges never help real ones reach the goal, keys or no keys', async () => {
  const w = world({ live: true });
  const real = await w.card(1000);
  const row = w.store.getPledge((await w.card(10_000)).pledgeId)!;
  w.store.pledges.set(row.id, { ...row, livemode: 0 });
  w.keys();
  await w.ship();
  assert.equal(w.status(real), 'released');
  // Under the cards-only rule a real company promise is never invoiced on the strength of test cards.
  const v = world({ live: true });
  v.pricedBefore();
  const p = v.promise(20_000);
  const test = v.store.getPledge((await v.card(10_000)).pledgeId)!;
  v.store.pledges.set(test.id, { ...test, livemode: 0 });
  v.keys();
  await v.ship();
  v.keys('stripe', 'paypal');
  await v.engine.sweep(after(1));
  assert.equal(v.status(p), 'released');
});
