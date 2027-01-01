import './temp-db'; // first: the store below is the server's own, on a throwaway database
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, type FundingState, type Pledge, type PledgeRail, type PledgeStore, type RailSource } from '../src/core';
import { db } from '../src/db';
import { sqliteStore } from '../src/pledges/sqlite-store';
import { memoryRail, testSettings, type Policy } from './core-fakes';

// The server can stop at any moment. Each test below runs one multi-step money operation and stops the
// process before its first write or provider call, then again from the start before its second, and so on
// through the last; every time a fresh engine on the same database takes over and its sweeps must finish
// what was decided: never charge a pledge the item let go, never let go one it was charging, never twice.
const T0 = new Date('2026-10-01T00:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const later = (d: Date, ms: number) => new Date(d.getTime() + ms);

db.prepare("INSERT INTO projects (id, slug, name) VALUES ('p', 'p', 'P')").run();

/** A process that stops before its `at`-th effect (a write or a provider call). Stopped, it does nothing more. */
function mortal(at: number) {
  const life = { effects: 0, stopped: false };
  const step = () => {
    if (life.stopped) throw new Error('stopped');
    if (++life.effects < at) return;
    life.stopped = true;
    throw new Error('the server stopped here');
  };
  const wrap = <T extends object>(o: T, effect: (key: string) => boolean): T =>
    new Proxy(o, {
      get(t, key, r) {
        const v = Reflect.get(t, key, r);
        if (typeof v !== 'function') return v;
        return (...args: unknown[]) => {
          if (effect(String(key))) step();
          else if (life.stopped) throw new Error('stopped');
          return v.apply(t, args);
        };
      },
    });
  const store: PledgeStore = wrap(sqliteStore, (k) => /^(update|insert)/.test(k));
  const rail = (r: PledgeRail): PledgeRail => {
    const at = (k: string) => k !== 'configured' && k !== 'testMode';
    return { ...wrap(r, at), name: r.name, configured: () => r.configured(), testMode: () => r.testMode(), save: wrap(r.save, at), collect: wrap(r.collect, at), release: wrap(r, at).release };
  };
  return { life, store, rail };
}

let n = 0;
/** One item with card pledges and company promises on it, on the real database, and the means to stop its server. */
async function world(o: { goal?: number; policy?: Partial<Policy>; shipUndoMs?: number; cards?: number[]; promises?: number[]; off?: number[]; matchCap?: number; live?: boolean }) {
  let now = T0;
  const f = `f${++n}`;
  const stripe = memoryRail(sqliteStore, { clock: () => now, live: o.live });
  const paypal = memoryRail(sqliteStore, { clock: () => now, live: o.live });
  paypal.rail.name = 'paypal';
  let paypalOn = true;
  let stripeOn = true;
  const settings = testSettings(o.policy, { companyPledges: true, companyMinCents: 100, companyMaxCents: 100_000, matching: true, poolMinCents: 100, poolMaxCents: 100_000, shipUndoMs: o.shipUndoMs ?? 0 });
  const boot = (store: PledgeStore, wrap: (r: PledgeRail) => PledgeRail) => {
    const all = () => [...(stripeOn ? [stripe.rail] : []), ...(paypalOn ? [paypal.rail] : [])].map(wrap);
    const rails: RailSource = { pick: (name) => (name ? all().find((r) => r.name === name) : all()[0]), byName: (name) => all().find((r) => r.name === name) };
    const e = createEngine({ store, rails, settings, clock: () => now, notifier: { send: async () => ({ delivered: true }) } });
    stripe.attach(e);
    paypal.attach(e);
    return e;
  };
  let engine = boot(sqliteStore, (r) => r);
  db.prepare("INSERT INTO features (id, project_id, title, status) VALUES (?, 'p', 'F', 'roadmap')").run(f);
  engine.acceptFeature(f, { goalCents: o.goal ?? 10_000, days: 30 });
  const drain = async () => {
    for (const x of [stripe, paypal]) while (x.webhooks.length) await x.webhooks.shift()!.run();
  };
  const card = async (cents: number, rail = 'stripe') => {
    const r = await engine.startPledge({ featureId: f, amountCents: cents, rail, successUrl: () => '', cancelUrl: () => '' });
    (rail === 'paypal' ? paypal : stripe).completeCheckout(sqliteStore.getPledge(r.pledgeId)!.checkout_ref!, 'ok');
    await drain();
    return r.pledgeId;
  };
  let pool = '';
  if (o.matchCap) {
    const r = await engine.startPool({ projectId: 'p', featureId: f, capCents: o.matchCap, ratioPct: 100, perPledgeCapCents: 2500, days: 20, collectBy: 'card', scopeLabel: 'it' });
    stripe.completeCheckout(sqliteStore.getPool(r.poolId)!.checkout_ref!, 'ok');
    await drain();
    engine.acceptPool(r.poolId);
    pool = r.poolId;
  }
  const cards: string[] = [];
  for (const c of o.cards ?? []) cards.push(await card(c));
  const off: string[] = [];
  for (const c of o.off ?? []) off.push(await card(c, 'paypal'));
  const promises = (o.promises ?? []).map((cents) => {
    const r = engine.startCompanyPledge({ featureId: f, amountCents: cents, email: 'ap@example.test' });
    db.prepare("INSERT INTO billing_details (pledge_id, legal_name, email) VALUES (?, 'Co', 'ap@example.test')").run(r.pledgeId);
    engine.acceptCompanyPledge(r.pledgeId);
    return r.pledgeId;
  });
  return {
    f,
    pool,
    cards,
    promises,
    off,
    stripe,
    paypal,
    drain,
    at: (d: Date) => (now = d),
    now: () => now,
    engine: () => engine,
    switchPaypal: (v: boolean) => (paypalOn = v),
    /** Every provider's keys, there or missing on this server. */
    switchKeys: (v: boolean) => (stripeOn = paypalOn = v),
    /** Run `op` on a server that stops before its `at`-th effect. True if it did stop. */
    async stopping(at: number, op: (e: typeof engine) => Promise<unknown>) {
      const m = mortal(at);
      const e = boot(m.store, m.rail);
      await op(e).catch((err) => {
        if (!m.life.stopped) throw err;
      });
      return m.life.stopped;
    },
    /** A fresh server on the same database: its sweeps, past every lease, with the provider's webhooks. */
    async restart() {
      engine = boot(sqliteStore, (r) => r);
      for (let i = 0; i < 4; i++) {
        now = later(now, 10 * MINUTE);
        await engine.sweep(now);
        await drain();
      }
    },
    item: () => sqliteStore.getFeature(f)! as FundingState,
    statuses: (ids: string[]) => ids.map((id) => sqliteStore.getPledge(id)!.status),
    row: (id: string) => sqliteStore.getPledge(id) as Pledge,
    /** Provider calls that would take money, or ask for it. */
    asked: () => stripe.calls.length + paypal.calls.length + stripe.invoiceCalls.length,
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** Run the scenario once for every effect it has, stopping before that one. Returns how many there were. */
async function everyStop(make: () => Promise<World>, run: (w: World, at: number) => Promise<boolean>) {
  for (let at = 1; at < 200; at++) if (!(await run(await make(), at))) return at - 1;
  throw new Error('never ran to the end');
}

const below = { goal: 10_000, policy: { GOAL_ALL_OR_NOTHING: true }, cards: [2000, 2000, 2000], promises: [1000] };

test('goal missed, stopped part-way through the releases: the restart releases the rest and charges nobody', async () => {
  const stops = await everyStop(
    () => world({ ...below, shipUndoMs: HOUR }),
    async (w, at) => {
      w.at(later(T0, DAY));
      await w.engine().shipFeature(w.f, 'https://example.com/r');
      w.at(later(T0, DAY + 2 * HOUR));
      const stopped = await w.stopping(at, (e) => e.settleShip(w.f));
      await w.restart();
      assert.equal(w.asked(), 0, `stopped before effect ${at}: a pledge that should be released was submitted for charge (${w.statuses([...w.cards, ...w.promises])})`);
      assert.deepEqual(w.statuses([...w.cards, ...w.promises]), ['released', 'released', 'released', 'released'], `stopped before effect ${at}`);
      return stopped;
    },
  );
  assert.ok(stops >= 7, `${stops} stops`);
});

test('goal missed with no undo window, stopped anywhere in the ship itself: nobody is charged', async () => {
  await everyStop(
    () => world(below),
    async (w, at) => {
      w.at(later(T0, DAY));
      const stopped = await w.stopping(at, (e) => e.shipFeature(w.f, 'https://example.com/r'));
      await w.restart();
      assert.equal(w.asked(), 0, `stopped before effect ${at}`);
      // Stopped before the ship was recorded: it never shipped, and its pledges wait as before.
      const want = w.item().status === 'accepted' ? ['active', 'active', 'active', 'promised'] : ['released', 'released', 'released', 'released'];
      assert.deepEqual(w.statuses([...w.cards, ...w.promises]), want, `stopped before effect ${at}`);
      return stopped;
    },
  );
});

test('goal missed: a sweep that runs while a release waits for the provider charges nobody', async () => {
  const w = await world(below);
  w.at(later(T0, DAY));
  let go = () => {};
  const slow = w.stripe.rail.release;
  w.stripe.rail.release = (x) => new Promise((ok) => (go = () => ok(slow(x))));
  const ship = w.engine().shipFeature(w.f, 'https://example.com/r');
  await new Promise((r) => setImmediate(r));
  w.stripe.rail.release = slow;
  await w.engine().sweep(w.now());
  go();
  await ship;
  assert.equal(w.asked(), 0, `charged while the item was being released (${w.statuses(w.cards)})`);
  assert.deepEqual(w.statuses([...w.cards, ...w.promises]), ['released', 'released', 'released', 'released']);
});

test('an item left half released by a stop before the outcome was kept: the rest are released, not charged', async () => {
  const w = await world(below);
  w.at(later(T0, DAY));
  // The row as the older version left it: shipped, one pledge released, no outcome recorded.
  sqliteStore.updateFeature(w.f, ['accepted'], { status: 'shipped', shipped_at: '2026-10-02T00:00:00Z', ship_url: 'https://example.com/r', charge_after: '2026-10-02T00:00:00Z' });
  sqliteStore.updatePledge(w.cards[0], {}, { status: 'released', closed_at: '2026-10-02T00:00:00Z', last_error: 'goal_not_reached' });
  await w.restart();
  assert.equal(w.asked(), 0);
  assert.deepEqual(w.statuses([...w.cards, ...w.promises]), ['released', 'released', 'released', 'released']);
});

test('goal reached, stopped part-way through the charges: everyone is charged once, nobody released', async () => {
  const reached = { ...below, goal: 7000 };
  const stops = await everyStop(
    () => world({ ...reached, shipUndoMs: HOUR }),
    async (w, at) => {
      w.at(later(T0, DAY));
      await w.engine().shipFeature(w.f, 'https://example.com/r');
      w.at(later(T0, DAY + 2 * HOUR));
      const stopped = await w.stopping(at, (e) => e.settleShip(w.f));
      await w.restart();
      assert.deepEqual(w.statuses([...w.cards, ...w.promises]), ['collected', 'collected', 'collected', 'invoiced'], `stopped before effect ${at}`);
      for (const id of w.cards) assert.equal(w.stripe.paymentsFor(id), 1, `stopped before effect ${at}: charged once`);
      assert.equal([...w.stripe.companyInvoices.values()].filter((i) => i.pledgeId === w.promises[0] && i.status === 'open').length, 1);
      return stopped;
    },
  );
  assert.ok(stops >= 10, `${stops} stops`);
});

test('goal reached: money refunded or withdrawn while charges wait never turns it into a missed one', async () => {
  const w = await world({ ...below, goal: 7000, off: [2000], cards: [2500, 2500], promises: [] });
  w.at(later(T0, DAY));
  w.switchPaypal(false); // this one can't be charged yet
  await w.engine().shipFeature(w.f, 'https://example.com/r');
  await w.drain();
  assert.deepEqual(w.statuses([...w.cards, ...w.off]), ['collected', 'collected', 'active']);
  w.engine().onPaymentReversed({ rail: 'stripe', paymentRef: w.row(w.cards[0]).payment_ref!, kind: 'refunded' });
  w.switchPaypal(true);
  await w.restart();
  assert.deepEqual(w.statuses([...w.cards, ...w.off]), ['refunded', 'collected', 'collected']);
});

// Real pledges, and a server whose provider keys are missing. Whether the goal was met is a question about
// what was pledged and promised, not about what this server can charge today: the item waits for its keys.
const waiting = { ...below, goal: 7000, live: true };
/** The item as it was priced before promises counted toward its goal: cards only. */
const pricedBefore = (w: World) => {
  const { goalCountsPromises: _, ...terms } = w.item().terms!;
  sqliteStore.updateFeature(w.f, ['accepted'], { terms: terms as FundingState['terms'] });
};
for (const before of [false, true]) {
  test(`goal reached with no provider keys${before ? ', priced under the cards-only rule' : ''}, stopped anywhere: it waits, and once the keys are back everyone is charged once`, async () => {
    const stops = await everyStop(
      async () => {
        const w = await world({ ...waiting, goal: before ? 6000 : 7000, shipUndoMs: HOUR });
        if (before) pricedBefore(w);
        w.switchKeys(false);
        return w;
      },
      async (w, at) => {
        const all = [...w.cards, ...w.promises];
        let back = false; // the keys had come back when it stopped
        w.at(later(T0, DAY));
        // Counted over the whole path: the ship, the settle with no keys, a sweep, then the settle with keys.
        const stopped = await w.stopping(at, async (e) => {
          await e.shipFeature(w.f, 'https://example.com/r');
          w.at(later(T0, DAY + 2 * HOUR));
          await e.settleShip(w.f);
          await e.sweep();
          assert.deepEqual(w.statuses(all), ['active', 'active', 'active', 'promised'], 'no keys: it waits');
          w.switchKeys(true);
          back = true;
          await e.chargeActive(w.f);
        });
        w.at(later(T0, DAY + 2 * HOUR));
        w.switchKeys(false);
        await w.restart();
        if (back) {
          // Stopped among the charges, and the keys missing again: nobody is let go for it.
          assert.ok(!w.statuses(all).includes('released'), `stopped before effect ${at}: ${w.statuses(all)}`);
        } else {
          const shipped = w.item().status === 'shipped';
          assert.deepEqual(w.statuses(all), ['active', 'active', 'active', 'promised'], `stopped before effect ${at}: still no keys, still waiting`);
          assert.notEqual(w.item().ship_outcome, 'release', `stopped before effect ${at}`);
          assert.equal(w.asked(), 0);
          if (shipped) assert.ok(all.every((id) => w.row(id).last_error === 'rail_unavailable'), 'each says why it waits');
          else assert.equal(at, 1, 'only a stop before the ship was recorded leaves it unshipped');
        }
        w.switchKeys(true);
        await w.restart();
        if (at > 1 || !stopped) {
          assert.deepEqual(w.statuses(all), ['collected', 'collected', 'collected', 'invoiced'], `stopped before effect ${at}`);
          for (const id of w.cards) assert.equal(w.stripe.paymentsFor(id), 1, `stopped before effect ${at}: charged once`);
          assert.equal([...w.stripe.companyInvoices.values()].filter((i) => i.pledgeId === w.promises[0] && i.status === 'open').length, 1);
        }
        return stopped;
      },
    );
    assert.ok(stops >= 15, `${stops} stops`);
  });
}

test('goal missed with no provider keys, stopped anywhere: everyone is released, and keys coming back charge nobody', async () => {
  await everyStop(
    async () => {
      const w = await world({ ...waiting, goal: 7001, shipUndoMs: HOUR });
      w.at(later(T0, DAY));
      await w.engine().shipFeature(w.f, 'https://example.com/r');
      w.at(later(T0, DAY + 2 * HOUR));
      w.switchKeys(false);
      return w;
    },
    async (w, at) => {
      const stopped = await w.stopping(at, (e) => e.settleShip(w.f));
      w.switchKeys(true);
      await w.restart();
      assert.equal(w.asked(), 0, `stopped before effect ${at}`);
      assert.deepEqual(w.statuses([...w.cards, ...w.promises]), ['released', 'released', 'released', 'released'], `stopped before effect ${at}`);
      for (const id of w.cards) assert.match(w.row(id).last_error ?? '', /^goal_not_reached/);
      return stopped;
    },
  );
});

for (const kind of ['expired', 'declined'] as const) {
  test(`${kind}, stopped part-way through the releases: the restart releases the rest at once, and charges nobody`, async () => {
    await everyStop(
      () => world({ cards: [2000, 2000, 2000], promises: [1000] }),
      async (w, at) => {
        w.at(later(T0, kind === 'expired' ? 31 * DAY : DAY));
        const stopped = await w.stopping(at, (e) => (kind === 'expired' ? e.sweep() : e.closeFeature(w.f, 'declined', null)));
        await w.restart();
        assert.equal(w.asked(), 0);
        const closed = w.item().status === kind;
        assert.deepEqual(w.statuses([...w.cards, ...w.promises]), closed ? ['released', 'released', 'released', 'released'] : ['active', 'active', 'active', 'promised'], `stopped before effect ${at}`);
        return stopped;
      },
    );
  });
}

test('an extension that releases everyone, stopped part-way: the rest are released, never charged at a ship', async () => {
  for (const shipFirst of [false, true]) {
    await everyStop(
      () => world({ policy: { DEADLINE_EXTENSION: 'release_all' }, cards: [2000, 2000, 2000], promises: [1000] }),
      async (w, at) => {
        w.at(later(T0, DAY));
        const stopped = await w.stopping(at, (e) => e.extendDeadline(w.f, { days: 10, manageUrl: () => '' }));
        const extended = w.item().deadline_at !== '2026-10-31T00:00:00Z';
        if (extended && shipFirst) await w.engine().shipFeature(w.f, 'https://example.com/r');
        await w.restart();
        assert.equal(w.asked(), 0);
        assert.deepEqual(w.statuses([...w.cards, ...w.promises]), extended ? ['released', 'released', 'released', 'released'] : ['active', 'active', 'active', 'promised'], `stopped before effect ${at}`);
        return stopped;
      },
    );
  }
});

test('a match settled without the pledges in its way, stopped part-way: the sponsor is charged once or can still be asked', async () => {
  await everyStop(
    async () => {
      const w = await world({ cards: [2000, 1000], off: [1500], matchCap: 5000 });
      w.at(later(T0, DAY));
      w.switchPaypal(false);
      await w.engine().shipFeature(w.f, 'https://example.com/r');
      await w.drain();
      return w;
    },
    async (w, at) => {
      const stopped = await w.stopping(at, (e) => e.settleMatchWithout(w.pool, w.f, w.off));
      await w.restart();
      if (!sqliteStore.findPledges({ poolId: w.pool }).length) {
        assert.ok(w.engine().heldUpMatch(w.pool, w.f), 'nothing was made: the maintainer can ask again');
        await w.engine().settleMatchWithout(w.pool, w.f, w.off);
        await w.restart();
      }
      const made = sqliteStore.findPledges({ poolId: w.pool });
      assert.deepEqual(made.map((m) => [m.amount_cents, m.status]), [[3000, 'collected']], `stopped before effect ${at}`);
      assert.equal(w.stripe.paymentsFor(made[0].id), 1);
      assert.deepEqual(w.statuses([...w.cards, ...w.off]), ['collected', 'collected', 'active'], 'the pledge left out stays as it was');
      return stopped;
    },
  );
});
