import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, featureMoney, policy as defaults, type Engine, type EngineSettings } from '../src/core';
import { followingClock, memoryRail, memoryStore, singleRail, testSettings, type Behavior, type Policy } from './core-fakes';

/**
 * Model-based test of the pledge engine: random event sequences, and after EVERY step the safety
 * properties below are checked against both the engine's records and the (fake) provider's.
 *
 *   S1 never charged twice: at most one successful payment per pledge; a retry reuses the charge
 *   S2 never charged before shipped (with a public https link, and after that moment)
 *   S3 never charged after decline, expiry or cancel, nor before a ship's undo window closes
 *   S4 a late ship charges nobody (unless the request's frozen terms say otherwise)
 *   S5 endings are final: shipped, declined, expired or merged, exactly once; a priced request
 *      (one that could hold pledges) is never merged
 *   T  frozen terms: a pledge is charged under exactly the terms frozen when its request was
 *      accepted, however the project's settings change afterwards
 *   S6 exact amount, currency and test/live mode
 *   S7 the provider decides: active only on a confirmed saved method, collected only on confirmed money
 *   S8 every board number sums from pledges carrying provider ids
 *   S9 a pledge counts only while the deadline its pledger saw still matches the request's
 *   L1 (after a final sweep) an accepted request past its deadline has become expired
 *   L2 (after draining) no pledge is stuck pending/active/charging on a closed request
 *
 * Company promises (pay by invoice if it ships), exercised when `company` is on:
 *   I1 at most one live (non-void) invoice per promise, and at most one paid
 *   I2 an invoice is made only for a promise the maintainer accepted, on a shipped request (public
 *      https link), after the undo window, never after release, withdrawal, decline or expiry, and
 *      never for a late ship unless the frozen terms say so; always under the frozen terms
 *   I3 exact amount and test/live mode
 *   S8′ promises are never money: the pledged total ignores them; "promised" is exactly the accepted
 *      promises not yet invoiced, "invoiced" exactly those with an open invoice at the provider
 *   L3 (after draining) no promise is stuck promised/invoicing on a request that is no longer open
 *   M0 money is never silent: every paid company invoice is its promise's collected payment, or noted
 * Matching pools ("a match"), exercised when `pools` is on:
 *   M1 a match is exactly ratio × each eligible collected pledge (counted up to the per-pledge cap,
 *      rounded down per pledge), in saved order, up to the pool's remaining cap, recomputed here
 *   M2 a pool's matches never sum past its cap
 *   M3 every pledge a match covers was a saved card (never a promise or another match), collected,
 *      saved by the pool's end date, on that item, in its mode; and every pledge on the item was
 *      final (or its pay-link window had passed) when the match was made
 *   M4 at most one match per (pool, item), ever; made only for a pool the maintainer accepted, on an
 *      item shipped strictly after that and strictly before the pool closed, past its undo window;
 *      made after the pool closed only by a withdrawn pool (P4: an item that shipped before a
 *      withdrawal is still owed its match)
 *   M5 no card match is made after its pool's card was let go (seen released at an earlier step)
 *   L4 (after draining) every pool has closed unless an item it covers is still open; no withdrawn
 *      pool still owes a shipped item with no match (P4); a closed card pool's card was let go at
 *      the provider, unless one of its matches is still being charged or waits on a pay link
 *   I4 (after draining) no live invoice (draft or open) exists that its promise's record doesn't
 *      reference, unless the promise is flagged for the maintainer. Attempts can be held mid-step
 *      while releases, retries, corrections, withdrawals, payments and other sweeps run.
 *
 * Events include out-of-order, duplicated, early and lost webhooks; lost charge responses retried
 * days later (after Stripe would have forgotten the idempotency key); concurrent ships; a ship
 * racing a funder's cancel; a ship at the exact deadline; clock jumps; and every maintainer and
 * funder action. Hand-rolled generator with a seeded PRNG (no new dependency): a failure prints
 * the seed and the step log, and re-running that seed reproduces it exactly.
 */

function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ENDINGS = ['shipped', 'declined', 'expired', 'merged'];

async function runSequence(seed: number, steps: number, policy: Policy = defaults, dedupe: 'adopt' | 'invoice-id' | 'none' = 'adopt', undoMs = 0, company = false, pools = false) {
  const rnd = prng(seed);
  const pick = <T,>(xs: T[]): T | undefined => (xs.length ? xs[Math.floor(rnd() * xs.length)] : undefined);
  const store = memoryStore();
  const provider = memoryRail(store, { dedupe, clock: () => now });
  // The deadlines each pledge may legitimately carry: the one in its consent, plus any extension
  // whose notice was actually delivered to its funder.
  const allowedDeadlines = new Map<string, Set<string>>();
  // The project's settings: the policy under test, which the maintainer may change mid-run.
  let project: EngineSettings = testSettings(policy, { shipUndoMs: undoMs, ...(company ? { companyPledges: true, companyMinCents: 100, companyMaxCents: 100_000, invoiceDueDays: 5, invoiceGraceDays: 3 } : {}), ...(pools ? { matching: true, poolMinCents: 100, poolMaxCents: 50_000 } : {}) })();
  const engine: Engine = createEngine({
    store,
    rails: singleRail(provider.rail),
    settings: () => project,
    // The run's simulated clock: webhooks land at the run's current time, never the real date.
    clock: () => now,
    notifier: {
      async send(n) {
        const r = rnd();
        if (r < 0.2) throw new Error('mail provider down');
        const delivered = r < 0.7 && Boolean(n.email);
        if (delivered && n.kind === 'deadline_extended') allowedDeadlines.get(n.pledgeId)?.add(n.newDeadline);
        return { delivered };
      },
    },
  });
  provider.attach(engine);

  let now = new Date('2026-10-01T00:00:00Z');
  const log: string[] = [];
  const tokens = new Map<string, string>();
  const released = new Set<string>(); // pledges ever seen released
  const funderCanceled = new Set<string>();
  const closedAt = new Map<string, number>(); // feature → when it was first seen declined/expired
  const ending = new Map<string, string>(); // feature → its first ending
  const termsAtStart = new Map<string, string>(); // pledge → its request's frozen terms when it started
  let checkedCalls = 0;
  let checkedInvoiceCalls = 0;
  const cw = (w: number) => (company ? w : 0); // company actions: absent (weight 0) unless asked for
  const pw = (w: number) => (pools ? w : 0); // pool actions: likewise
  const seenMatch = new Set<string>();
  const releasedSeen = new Set<string>(); // card pools seen with their card let go, at an earlier check
  const poolList = () => [...store.pools.values()];
  // Sweeps whose invoice attempt is held at a step: they run on while other actions interleave.
  let inflight: Promise<unknown>[] = [];
  const drainInflight = async () => {
    provider.cancelPause();
    while (inflight.length) {
      provider.resumePaused();
      const done = await Promise.race([Promise.all(inflight).then(() => true), new Promise<boolean>((r) => setImmediate(() => r(false)))]);
      if (done) inflight = [];
    }
  };

  for (let i = 1; i <= 6; i++) {
    store.features.set(`f${i}`, { id: `f${i}`, title: `F${i}`, status: 'roadmap', hidden: false, goal_cents: null, deadline_at: null, ...(pools ? { project_id: 'p' } : {}) });
  }
  // Four requests start accepted (short and long deadlines) so pledging has somewhere to go.
  engine.acceptFeature('f1', { goalCents: 5000, days: 20, now });
  engine.acceptFeature('f2', { goalCents: 900, days: 3, now });
  engine.acceptFeature('f3', { goalCents: 2500, days: 45, now });
  engine.acceptFeature('f4', { goalCents: 100_000, days: 10, now });

  const features = () => [...store.features.values()];
  const pledges = () => [...store.pledges.values()];
  const safe = async (label: string, fn: () => unknown) => {
    log.push(label);
    try {
      await fn();
    } catch (e) {
      if (!(e instanceof Error) || !('status' in e)) throw e; // CoreError refusals are fine; anything else is a bug
    }
  };
  const ship = (id: string) => engine.shipFeature(id, 'https://example.com/release', now);

  const actions: [number, () => Promise<void>][] = [
    [2, () => safe('accept', () => { const f = pick(features()); return f && engine.acceptFeature(f.id, { goalCents: 500 + Math.floor(rnd() * 20000), days: 1 + Math.floor(rnd() * 30), now }); })],
    [16, () => safe('pledge', async () => {
      const f = pick(features().filter((x) => x.status === 'accepted')) ?? pick(features());
      if (!f) return;
      const r = await engine.startPledge({ featureId: f.id, amountCents: 100 + Math.floor(rnd() * 5000), successUrl: () => 'https://x/ok', cancelUrl: () => 'https://x/no', now });
      tokens.set(r.pledgeId, r.manageToken);
      termsAtStart.set(r.pledgeId, JSON.stringify(store.getFeature(f.id)!.terms ?? null));
    })],
    [9, () => safe('complete checkout', () => {
      const s = pick([...provider.sessions.entries()].filter(([, v]) => v.status === 'open'));
      const x = rnd();
      const b: Behavior = x < 0.6 ? 'ok' : x < 0.75 ? 'slow' : x < 0.88 ? 'auth' : 'decline';
      if (s) provider.completeCheckout(s[0], b);
    })],
    [2, () => safe('expire checkout', () => { const s = pick([...provider.sessions.entries()].filter(([, v]) => v.status === 'open')); if (s) provider.expireCheckout(s[0]); })],
    [14, () => safe('deliver webhook (any order, maybe again)', async () => {
      if (!provider.webhooks.length) return;
      const k = Math.floor(rnd() * provider.webhooks.length);
      const w = provider.webhooks[k];
      if (rnd() > 0.25) provider.webhooks.splice(k, 1);
      await w.run();
    })],
    [dedupe === 'adopt' ? 1 : 0, () => safe('lose a webhook', () => { if (provider.webhooks.length) provider.webhooks.splice(Math.floor(rnd() * provider.webhooks.length), 1)[0].lost?.(); })],
    [1, () => safe('payment rail goes away / comes back', () => provider.setReady(rnd() < 0.5))],
    [1, () => safe('operator swaps test and live keys', () => provider.setLive(rnd() < 0.5))],
    [1, () => safe('ship interrupted right after the status flip (crash)', () => {
      const f = pick(features().filter((x) => x.status === 'accepted'));
      const at = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
      if (f) store.updateFeature(f.id, ['accepted'], { status: 'shipped', shipped_at: at, ship_url: 'https://example.com/release', charge_after: at });
    })],
    [3, () => safe('funder cancel', async () => {
      const p = pick(pledges());
      if (!p) return;
      const right = rnd() < 0.85;
      const r = await engine.cancelPledge(p.id, right ? tokens.get(p.id)! : 'nope', now);
      if (right && r) funderCanceled.add(p.id);
    })],
    [2, () => safe('extend deadline', () => { const f = pick(features()); return f && engine.extendDeadline(f.id, { days: 1 + Math.floor(rnd() * 15), manageUrl: () => 'https://x/m', now }); })],
    [3, () => safe('ship', () => { const f = pick(features()); return f && ship(f.id); })],
    [1, () => safe('ship twice at once', async () => { const f = pick(features()); if (f) await Promise.allSettled([ship(f.id), ship(f.id)]); })],
    [1, () => safe('ship while a funder cancels', async () => {
      const p = pick(pledges().filter((x) => x.status === 'active'));
      if (!p) return;
      const [, c] = await Promise.allSettled([ship(p.feature_id), engine.cancelPledge(p.id, tokens.get(p.id)!, now)]);
      if (c.status === 'fulfilled') funderCanceled.add(p.id);
    })],
    [1, () => safe('ship at the exact deadline', async () => {
      // Forward only: the clock never runs backwards (a deadline already behind us is the sweep's case).
      const f = pick(features().filter((x) => x.status === 'accepted' && x.deadline_at && Date.parse(x.deadline_at) >= now.getTime()));
      if (!f) return;
      now = new Date(f.deadline_at!);
      await Promise.allSettled([engine.sweep(now), ship(f.id)]);
    })],
    [3, () => safe('retry charges', () => { const f = pick(features().filter((x) => x.status === 'shipped')); return f && engine.chargeActive(f.id, now); })],
    [dedupe === 'none' ? 0 : 2, () => safe('lose the next charge response', () => provider.loseNextChargeResponse())],
    [1, () => safe('next charge webhook arrives before the answer', () => provider.webhookBeforeAnswer())],
    [undoMs ? 2 : 0, () => safe('undo a ship inside its window', () => {
      const f = pick(features().filter((x) => x.status === 'shipping'));
      if (f) engine.undoShip(f.id, now);
    })],
    [1, () => safe('merge a request into another', () => { const f = pick(features()); return f && engine.mergeFeature(f.id, now); })],
    [2, () => safe('maintainer changes the project settings', () => {
      project = {
        ...project,
        funderCancel: rnd() < 0.5 ? 'before_charge' : 'never',
        deadlineExtension: pick(['keep_and_notify', 'release_all', 'forbid'] as const)!,
        lateShipCharges: rnd() < 0.3,
        goalAllOrNothing: rnd() < 0.3,
        payLinkDays: 3 + Math.floor(rnd() * 10),
      };
    })],
    [1, () => safe('decline', () => { const f = pick(features()); return f && engine.closeFeature(f.id, 'declined', null, now); })],
    [4, () => safe('sweep', () => engine.sweep(now))],
    [5, () => safe('advance clock', () => { now = new Date(now.getTime() + (rnd() < 0.6 ? HOUR * (1 + rnd() * 12) : DAY * (1 + rnd() * 4))); })],
    [1, () => safe('advance clock > 24h (idempotency keys forgotten)', () => { now = new Date(now.getTime() + DAY * (1.1 + rnd() * 3)); })],
    [3, () => safe('pay a pay link', () => { const inv = pick([...provider.invoices.entries()].filter(([, v]) => v.status === 'open')); if (inv) provider.payInvoice(inv[0]); })],
    [cw(8), () => safe('company promises to pay by invoice', () => {
      const f = pick(features().filter((x) => x.status === 'accepted')) ?? pick(features());
      if (!f) return;
      const r = engine.startCompanyPledge({ featureId: f.id, amountCents: 100 + Math.floor(rnd() * 20000), email: 'billing@example.test', now });
      store.billing.set(r.pledgeId, { name: 'Example Co', email: 'billing@example.test', poNumber: 'PO-1', reference: null, address: null, taxId: null, revision: 0 });
      tokens.set(r.pledgeId, r.manageToken);
      termsAtStart.set(r.pledgeId, JSON.stringify(store.getFeature(f.id)!.terms ?? null));
    })],
    [cw(6), () => safe('maintainer accepts a company promise', () => { const p = pick(pledges().filter((x) => x.collect_by === 'invoice' && !x.accepted_at)); return p && engine.acceptCompanyPledge(p.id, now); })],
    [cw(1), () => safe('maintainer declines a company promise', () => { const p = pick(pledges().filter((x) => x.collect_by === 'invoice')); return p && engine.declineCompanyPledge(p.id, now); })],
    [cw(4), () => safe('company pays its invoice (maybe late, maybe out of band)', () => {
      const inv = pick([...provider.companyInvoices.entries()].filter(([, v]) => v.status === 'open'));
      if (inv) provider.payCompanyInvoice(inv[0], rnd() < 0.25);
    })],
    [cw(1), () => safe('maintainer voids a company invoice', () => { const inv = pick([...provider.companyInvoices.entries()].filter(([, v]) => v.status === 'open')); if (inv) provider.voidCompanyInvoice(inv[0]); })],
    [cw(1), () => safe('lose the next invoice response', () => provider.loseNextInvoiceResponse())],
    [cw(2), () => safe('the process stops partway through the next invoice', () => provider.crashNextInvoice((1 + Math.floor(rnd() * 3)) as 1 | 2 | 3))],
    [cw(1), () => safe('maintainer releases a stuck promise', () => { const p = pick(pledges().filter((x) => x.collect_by === 'invoice' && x.status === 'invoicing')); return p && engine.releaseStuckPromise(p.id, now); })],
    [cw(1), () => safe('maintainer retries a stuck promise', () => { const p = pick(pledges().filter((x) => x.collect_by === 'invoice' && x.status === 'invoicing')); return p && engine.retryStuckPromise(p.id, { now }); })],
    [cw(5), () => safe('an invoice attempt starts and is held at a step (a sweep, or retry charges)', async () => {
      const held = provider.pausedCount();
      provider.pauseNextInvoice((1 + Math.floor(rnd() * 7)) as 1 | 2 | 3 | 4 | 5 | 6 | 7);
      let finished = false;
      const shipped = pick(features().filter((f) => f.status === 'shipped' && pledges().some((p) => p.feature_id === f.id && ['promised', 'invoicing'].includes(p.status))));
      const run = Promise.resolve(shipped && rnd() < 0.7 ? engine.chargeActive(shipped.id, now) : engine.sweep(now))
        .catch(() => {})
        .finally(() => (finished = true));
      // Until this sweep's attempt is held, or the sweep made none: the hold is for this sweep only.
      while (!finished && provider.pausedCount() === held) await new Promise((r) => setImmediate(r));
      provider.cancelPause();
      if (!finished) inflight.push(run);
    })],
    [cw(2), () => safe('held invoice attempts go on', () => drainInflight())],
    [cw(1), () => safe('Stripe search goes down / comes back', () => provider.setSearchDown(rnd() < 0.5))],
    [pw(5), () => safe('a sponsor offers a match (card or invoice; one item or the project)', async () => {
      const f = rnd() < 0.6 ? pick(features().filter((x) => x.status === 'accepted')) : undefined;
      const invoice = rnd() < 0.35;
      const r = await engine.startPool({
        projectId: 'p',
        featureId: f?.id ?? null,
        capCents: 100 + Math.floor(rnd() * 8000),
        ratioPct: pick([50, 100, 200])!,
        perPledgeCapCents: pick([150, 500, 1000, 5000])!,
        days: 1 + Math.floor(rnd() * 30),
        collectBy: invoice ? 'invoice' : 'card',
        email: invoice ? 'sponsor@example.test' : null,
        scopeLabel: f ? f.title : 'the project',
        now,
      });
      if (invoice) store.poolBilling.set(r.poolId, { name: 'Sponsor Co', email: 'sponsor@example.test', poNumber: null, reference: null, address: null, taxId: null, revision: 0 });
    })],
    [pw(4), () => safe('maintainer accepts a match offer', () => { const p = pick(poolList().filter((x) => x.status === 'offered')); return p && engine.acceptPool(p.id, now); })],
    [pw(1), () => safe('maintainer declines a match offer', () => { const p = pick(poolList()); return p && engine.declinePool(p.id, now); })],
    [pw(2), () => safe('the sponsor withdraws (or the maintainer stops) a match', () => {
      const p = pick(poolList());
      if (!p) return;
      const x = rnd();
      return engine.withdrawPool(p.id, x < 0.15 ? { token: 'nope' } : x < 0.7 ? { token: engine.poolManageToken(p.id) } : { maintainer: true }, now);
    })],
    [pw(1), () => safe('a collected pledge is refunded', () => { const p = pick(pledges().filter((x) => x.status === 'collected' && x.payment_ref && x.collect_by === 'card')); return p && engine.onPaymentReversed({ rail: 'stripe', paymentRef: p.payment_ref!, kind: 'refunded', now }); })],
    [cw(1), () => safe('maintainer corrects a stuck promise\'s billing details', async () => {
      const p = pick(pledges().filter((x) => x.collect_by === 'invoice' && x.status === 'invoicing'));
      if (!p) return;
      await engine.prepareCorrection(p.id, now);
      const b = store.billing.get(p.id)!;
      store.billing.set(p.id, { ...b, email: 'corrected@example.test', revision: b.revision + 1 });
    })],
  ];
  const total = actions.reduce((a, [w]) => a + w, 0);

  const check = () => {
    const where = () => `seed ${seed}\n${log.map((l, i) => `${i + 1}. ${l}`).join('\n')}`;
    for (const c of provider.calls.slice(checkedCalls)) {
      assert.equal(c.featureStatus, 'shipped', `S2: charge before ship (${c.pledgeId})\n${where()}`);
      assert.match(String(c.shipUrl), /^https:\/\//, `S2: shipped without a public https link\n${where()}`);
      assert.ok(Date.parse(String(c.shippedAt)) <= now.getTime(), `S2: charged before the ship moment\n${where()}`);
      assert.equal(c.pledgeStatus, 'charging', `charge without a charging claim (${c.pledgeId})\n${where()}`);
      assert.ok(!released.has(c.pledgeId), `S3: charge after release (${c.pledgeId})\n${where()}`);
      assert.ok(!funderCanceled.has(c.pledgeId), `S3: charge after the funder canceled (${c.pledgeId})\n${where()}`);
      const f = store.getPledge(c.pledgeId)!.feature_id;
      assert.ok(!closedAt.has(f), `S3: charge on a declined/expired request\n${where()}`);
      assert.ok(c.chargeAfter && Date.parse(c.chargeAfter) <= now.getTime(), `S3: charged inside the undo window (${c.pledgeId})\n${where()}`);
      const terms = JSON.parse(c.termsAtCharge);
      assert.ok(terms, `T: charged without frozen terms\n${where()}`);
      // T is about what a funder pledged under; a match's terms are its pool's, checked by M1–M4.
      if (!store.getPledge(c.pledgeId)!.pool_id) assert.equal(c.termsAtCharge, termsAtStart.get(c.pledgeId), `T: charged under terms other than those frozen when it was pledged (${c.pledgeId})\n${where()}`);
      if (!terms.lateShipCharges) {
        assert.ok(Date.parse(String(c.shippedAt)) <= Date.parse(c.pledgeDeadline), `S4: late ship charged (${c.pledgeId})\n${where()}`);
      }
      assert.equal(c.amountCents, c.pledgeAmount, `S6: charged a different amount\n${where()}`);
      assert.equal(c.livemode, c.pledgeLivemode, `S6: charged across test/live mode\n${where()}`);
    }
    checkedCalls = provider.calls.length;

    for (const c of provider.invoiceCalls.slice(checkedInvoiceCalls)) {
      assert.equal(c.featureStatus, 'shipped', `I2: invoice before ship (${c.pledgeId})\n${where()}`);
      assert.match(String(c.shipUrl), /^https:\/\//, `I2: invoiced without a public https link\n${where()}`);
      assert.ok(Date.parse(String(c.shippedAt)) <= now.getTime(), `I2: invoiced before the ship moment\n${where()}`);
      assert.ok(c.chargeAfter && Date.parse(c.chargeAfter) <= now.getTime(), `I2: invoiced inside the undo window (${c.pledgeId})\n${where()}`);
      assert.equal(c.pledgeStatus, 'invoicing', `I2: invoice without an invoicing claim (${c.pledgeId})\n${where()}`);
      assert.ok(c.accepted, `I2: invoiced a promise the maintainer never accepted (${c.pledgeId})\n${where()}`);
      assert.ok(c.billingName, `I2: invoice without billing details\n${where()}`);
      assert.ok(!released.has(c.pledgeId), `I2: invoice after release (${c.pledgeId})\n${where()}`);
      assert.ok(!funderCanceled.has(c.pledgeId), `I2: invoice after the company withdrew (${c.pledgeId})\n${where()}`);
      assert.ok(!closedAt.has(store.getPledge(c.pledgeId)!.feature_id), `I2: invoice on a declined/expired request\n${where()}`);
      const terms = JSON.parse(c.termsAtCharge);
      if (!store.getPledge(c.pledgeId)!.pool_id) assert.equal(c.termsAtCharge, termsAtStart.get(c.pledgeId), `I2/T: invoiced under terms other than those frozen when it was promised\n${where()}`);
      if (!terms.lateShipCharges) assert.ok(Date.parse(String(c.shippedAt)) <= Date.parse(c.pledgeDeadline), `I2: late ship invoiced (${c.pledgeId})\n${where()}`);
      assert.equal(c.amountCents, c.pledgeAmount, `I3: invoiced a different amount\n${where()}`);
      assert.equal(c.livemode, c.pledgeLivemode, `I3: invoiced across test/live mode\n${where()}`);
    }
    checkedInvoiceCalls = provider.invoiceCalls.length;
    for (const p of pledges().filter((x) => x.collect_by === 'invoice')) {
      const mine = [...provider.companyInvoices.entries()].filter(([, v]) => v.pledgeId === p.id);
      assert.ok(mine.filter(([, v]) => v.status !== 'void').length <= 1, `I1: promise ${p.id} has more than one live invoice\n${where()}`);
      assert.ok(mine.filter(([, v]) => v.status === 'paid').length <= 1, `I1: promise ${p.id} paid more than once\n${where()}`);
      assert.ok(!p.payment_method_ref, `promise ${p.id} carries a saved method\n${where()}`);
      assert.ok(!['pending', 'active', 'charging', 'action_required'].includes(p.status), `promise ${p.id} took the card path (${p.status})\n${where()}`);
      if (mine.length) assert.equal(store.getFeature(p.feature_id)!.status, 'shipped', `I2: an invoice exists for an unshipped request\n${where()}`);
      if (p.status === 'invoiced') {
        const inv = provider.companyInvoices.get(String(p.pay_link_ref));
        // Open, or paid/voided with its webhook still on the way (the provider decides, by webhook: S7).
        assert.ok(inv && inv.pledgeId === p.id, `S8′: invoiced without that invoice at the provider (${p.id})\n${where()}`);
      }
    }
    // S8′: promises are counted apart, from facts the engine doesn't compute itself.
    for (const f of features()) {
      const mine = pledges().filter((p) => p.feature_id === f.id);
      for (const mode of [0, 1]) {
        // A sponsor's invoiced match is never a company promise (S8′): it is left out here, and checked below.
        const inMode = mine.filter((p) => p.livemode === mode && p.collect_by === 'invoice' && p.accepted_at && !p.pool_id);
        const board = featureMoney(mine, mode);
        const promised = inMode.filter((p) => ['promised', 'invoicing'].includes(p.status) && ![...provider.companyInvoices.values()].some((v) => v.pledgeId === p.id && v.status === 'paid')).reduce((a, p) => a + p.amount_cents, 0);
        const invoiced = inMode.filter((p) => p.status === 'invoiced' && provider.companyInvoices.get(String(p.pay_link_ref))?.status === 'open').reduce((a, p) => a + p.amount_cents, 0);
        // A paid invoice whose webhook hasn't landed yet is still "promised" or "invoiced" on the board (S7: the provider decides, by webhook).
        assert.ok(board.promised_cents >= promised, `S8′: promised total below the accepted, uninvoiced promises\n${where()}`);
        assert.equal(board.promised_cents, inMode.filter((p) => ['promised', 'invoicing'].includes(p.status)).reduce((a, p) => a + p.amount_cents, 0), `S8′: promised total\n${where()}`);
        assert.ok(board.invoiced_cents >= invoiced, `S8′: invoiced total below the open invoices\n${where()}`);
        assert.equal(board.pledged_cents, mine.filter((p) => p.livemode === mode && p.collect_by === 'card' && !p.pool_id && ['active', 'charging', 'action_required'].includes(p.status) && p.payment_method_ref).reduce((a, p) => a + p.amount_cents, 0), `S8′: a promise or a match leaked into the pledged total\n${where()}`);
        const asPromise = featureMoney(mine.filter((p) => p.pool_id), mode);
        assert.equal(asPromise.promised_cents + asPromise.invoiced_cents + asPromise.companies + asPromise.pledged_cents + asPromise.backers, 0, `S8′: a match counted as a promise, a pledge or a backer\n${where()}`);
        const unaccepted = mine.filter((p) => p.livemode === mode && p.collect_by === 'invoice' && !p.accepted_at);
        if (unaccepted.length) assert.ok(board.promised_cents + board.invoiced_cents <= inMode.reduce((a, p) => a + p.amount_cents, 0), `S8′: an unaccepted promise was counted\n${where()}`);
      }
    }

    for (const f of features()) {
      const first = ending.get(f.id);
      if (first) assert.equal(f.status, first, `S5: ending ${first} became ${f.status}\n${where()}`);
      else if (ENDINGS.includes(f.status)) ending.set(f.id, f.status);
      if ((f.status === 'declined' || f.status === 'expired') && !closedAt.has(f.id)) closedAt.set(f.id, now.getTime());
      if (f.status === 'merged') assert.equal(pledges().filter((p) => p.feature_id === f.id).length, 0, `S5: a request that could hold pledges was merged\n${where()}`);
    }

    for (const p of pledges()) {
      const f = store.getFeature(p.feature_id)!;
      const paid = provider.paymentsFor(p.id);
      assert.ok(paid <= 1, `S1: pledge ${p.id} paid ${paid} times\n${where()}`);
      if (paid) assert.equal(f.status, 'shipped', `S2: money moved for an unshipped request\n${where()}`);
      if (released.has(p.id)) assert.equal(p.status, 'released', `S3: released pledge came back as ${p.status}\n${where()}`);
      if (funderCanceled.has(p.id)) assert.ok(['released', 'canceled'].includes(p.status), `S3: funder-canceled pledge is ${p.status}\n${where()}`);
      assert.equal(p.currency, 'usd', `S6: currency\n${where()}`);
      if (['active', 'charging', 'action_required'].includes(p.status)) {
        const m = provider.methods.get(String(p.payment_method_ref));
        // A match pledge rides on its pool's card: the method the provider confirmed for that pool.
        assert.ok(m && m.pledgeId === (p.pool_id ? `pool:${p.pool_id}` : p.id), `S7: ${p.status} without a provider-confirmed saved method\n${where()}`);
        assert.equal(provider.sessions.get(String(p.checkout_ref))?.status, 'complete', `S7: active but checkout not completed\n${where()}`);
      }
      if (p.status === 'collected') {
        assert.ok(paid === 1 && p.payment_ref, `S7: collected without confirmed money\n${where()}`);
      }
      if (!allowedDeadlines.has(p.id)) allowedDeadlines.set(p.id, new Set([p.deadline_at]));
      assert.ok(allowedDeadlines.get(p.id)!.has(p.deadline_at), `S9: pledge ${p.id} moved to a deadline its funder was never told about\n${where()}`);
      if (p.status === 'active' && f.status === 'accepted') {
        assert.ok(p.deadline_at <= String(f.deadline_at), `S9: pledge deadline beyond the request's\n${where()}`);
      }
      if (p.status === 'released') released.add(p.id);
    }

    // M1–M4: matches.
    for (const mp of pledges().filter((x) => x.pool_id)) {
      const pool = store.pools.get(mp.pool_id!)!;
      const same = pledges().filter((x) => x.pool_id === mp.pool_id && x.feature_id === mp.feature_id);
      assert.equal(same.length, 1, `M4: pool ${mp.pool_id} has ${same.length} matches on ${mp.feature_id}\n${where()}`);
      if (seenMatch.has(mp.id)) continue;
      seenMatch.add(mp.id); // first sight: the step that made it, so "now" is when it was made
      const f = store.getFeature(mp.feature_id)!;
      assert.ok(pool.accepted_at && mp.created_at >= pool.accepted_at, `M4: match before the pool was accepted\n${where()}`);
      assert.ok(!pool.closed_at || mp.created_at <= pool.closed_at || pool.status === 'withdrawn', `M4: match after the pool closed\n${where()}`);
      assert.ok(pool.status !== 'withdrawn' || f.shipped_at! < pool.closed_at!, `M4 (P4): withdrawn pool matched an item that shipped in or after the second it was withdrawn\n${where()}`);
      assert.ok(pool.collect_by !== 'card' || !releasedSeen.has(pool.id), `M5: card match ${mp.id} made after its pool's card was let go\n${where()}`);
      assert.equal(f.status, 'shipped', `M4: match on an unshipped item\n${where()}`);
      assert.ok(f.shipped_at! > pool.accepted_at!, `M4: match on an item not shipped after the pool was accepted\n${where()}`);
      assert.ok(Date.parse(f.charge_after ?? f.shipped_at!) <= now.getTime(), `M4: match inside the undo window\n${where()}`);
      const card = pledges().filter((x) => x.feature_id === f.id && x.collect_by === 'card' && !x.pool_id && x.livemode === pool.livemode);
      const cutoff = Date.parse(f.shipped_at!) + (f.terms!.payLinkDays + 1) * DAY;
      assert.ok(!card.some((x) => ['active', 'charging'].includes(x.status)), `M3: match made while a charge was still unresolved\n${where()}`);
      assert.ok(now.getTime() >= cutoff || !card.some((x) => x.status === 'action_required'), `M3: match made while a pay link was still open\n${where()}`);
      // Started by the end date (checkout opened), saved within the grace after it, collected; in the order started.
      const eligible = card.filter((x) => x.status === 'collected' && x.payment_ref && x.activated_at && x.created_at <= pool.ends_at && Date.parse(x.activated_at) <= Date.parse(pool.ends_at) + 3_600_000).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
      assert.match(pool.ends_at, /T23:59:59Z$/, `M3: a pool's end date is not the end of a UTC day\n${where()}`);
      const lines = store.lines.filter((l) => l.match_pledge_id === mp.id);
      for (const l of lines) {
        const lp = store.getPledge(l.pledge_id)!;
        assert.ok(eligible.some((e) => e.id === lp.id), `M3: match covers pledge ${lp.id} (${lp.status}, ${lp.collect_by}) that wasn't an eligible collected pledge\n${where()}`);
        assert.equal(l.counted_cents, Math.min(lp.amount_cents, pool.per_pledge_cap_cents), `M1: counted wrong\n${where()}`);
      }
      const earlier = pledges().filter((x) => x.pool_id === pool.id && x.id !== mp.id && seenMatch.has(x.id) && x.status !== 'released' && x.status !== 'canceled' && x.created_at <= mp.created_at);
      const remaining = pool.cap_cents - earlier.reduce((a, x) => a + x.amount_cents, 0);
      const full = eligible.reduce((a, x) => a + Math.floor((Math.min(x.amount_cents, pool.per_pledge_cap_cents) * pool.ratio_pct) / 100), 0);
      assert.equal(mp.amount_cents, Math.max(0, Math.min(full, remaining)), `M1: match ${mp.amount_cents}, expected min(${full}, ${remaining})\n${where()}`);
      assert.equal(lines.reduce((a, l) => a + l.matched_cents, 0), mp.amount_cents, `M1: lines don't sum to the match\n${where()}`);
      if (mp.amount_cents < 50) assert.equal(mp.status, 'released', `M1: a match below the minimum is charged\n${where()}`);
    }
    for (const pool of poolList()) {
      const used = pledges().filter((x) => x.pool_id === pool.id && x.status !== 'released' && x.status !== 'canceled').reduce((a, x) => a + x.amount_cents, 0);
      assert.ok(used <= pool.cap_cents, `M2: pool ${pool.id} used ${used} of ${pool.cap_cents}\n${where()}`);
      if (pool.collect_by === 'card' && pool.method_released_at) releasedSeen.add(pool.id);
    }

    // S8: the board number for every request equals the sum over pledges carrying provider ids.
    for (const f of features()) {
      const mine = pledges().filter((p) => p.feature_id === f.id);
      for (const mode of [0, 1]) {
        const inMode = mine.filter((p) => p.livemode === mode);
        const board = featureMoney(mine, mode);
        // (A sponsor's match is money only once collected: never in the pledged total.)
        const byIds = inMode.filter((p) => !p.pool_id && ['active', 'charging', 'action_required'].includes(p.status) && provider.methods.has(String(p.payment_method_ref))).reduce((a, p) => a + p.amount_cents, 0);
        const collected = inMode.filter((p) => p.status === 'collected' && provider.paymentsFor(p.id) === 1).reduce((a, p) => a + p.amount_cents, 0);
        assert.equal(board.pledged_cents, byIds, `S8: pledged total doesn't trace to saved methods\n${where()}`);
        assert.equal(board.collected_cents, collected, `S8: collected total doesn't trace to payments\n${where()}`);
      }
    }
  };

  for (let s = 0; s < steps; s++) {
    let r = rnd() * total;
    const [, act] = actions.find(([w]) => (r -= w) < 0) ?? actions[0];
    await act();
    check();
  }

  // Liveness: held attempts go on, rail back, deliver everything, move past every deadline and pay-link window, sweep.
  await drainInflight();
  provider.setReady(true);
  provider.clearInvoiceFaults();
  while (provider.webhooks.length) {
    log.push('drain webhook');
    await provider.webhooks.shift()!.run();
    check();
  }
  now = new Date(now.getTime() + 120 * DAY);
  // Sweep under each set of keys, so charges started in either mode get reconciled.
  provider.setLive(false);
  await safe('final sweep (test keys)', () => engine.sweep(now));
  check(); // each sweep's matches are judged against the state they were made in
  provider.setLive(true);
  await safe('final sweep (live keys)', () => engine.sweep(new Date(now.getTime() + 5 * DAY)));
  check(); // each sweep's matches are judged against the state they were made in
  provider.setLive(false);
  await safe('final sweep again', () => engine.sweep(new Date(now.getTime() + 10 * DAY)));
  while (provider.webhooks.length) await provider.webhooks.shift()!.run();
  if (pools) {
    // Matches wait for the charges they count to be heard back, which the drain above just did: the
    // next sweep (hourly in a deployment) settles them and ends what can end.
    await safe('one more sweep (pools)', () => engine.sweep(new Date(now.getTime() + 11 * DAY)));
    while (provider.webhooks.length) await provider.webhooks.shift()!.run();
    await safe('and one more (pools)', () => engine.sweep(new Date(now.getTime() + 12 * DAY)));
    while (provider.webhooks.length) await provider.webhooks.shift()!.run();
  }
  check();
  const where = () => `seed ${seed}\n${log.map((l, i) => `${i + 1}. ${l}`).join('\n')}`;
  for (const f of features()) {
    assert.ok(!(f.status === 'accepted' && Date.parse(String(f.deadline_at)) < now.getTime()), `L1: ${f.id} accepted past its deadline\n${where()}`);
    assert.notEqual(f.status, 'shipping', `L1: ${f.id} still inside an undo window that closed long ago\n${where()}`);
    if (f.status !== 'accepted') {
      for (const p of pledges().filter((x) => x.feature_id === f.id)) {
        assert.ok(!['pending', 'active', 'charging'].includes(p.status), `L2: pledge ${p.id} stuck ${p.status} on a ${f.status} request (attempts=${p.invoice_attempts}, last_error=${p.last_error}, claim=${p.invoice_claim}, at=${p.charge_attempted_at})\n${where()}`);
        // A promise that hit the attempt limit waits, flagged, for the maintainer (releaseStuckPromise): not stuck silently.
        const waiting = p.status === 'invoicing' && (p.invoice_attempts ?? 0) >= project.invoiceMaxAttempts && String(p.last_error).startsWith('invoice_stuck');
        assert.ok(!['promised', 'invoicing'].includes(p.status) || waiting, `L3: promise ${p.id} stuck ${p.status} on a ${f.status} request (attempts=${p.invoice_attempts}, last_error=${p.last_error}, claim=${p.invoice_claim}, at=${p.charge_attempted_at})\n${where()}`);
      }
    }
  }
  const promises = pledges().filter((p) => p.collect_by === 'invoice');
  // L4: pools close (unless an item they cover is still open), and a closed card pool's card is let go.
  for (const pool of poolList()) {
    const open = (pool.feature_id ? [store.getFeature(pool.feature_id)!] : features()).some((f) => ['accepted', 'shipping'].includes(f.status));
    const why = () => JSON.stringify((pool.feature_id ? [store.getFeature(pool.feature_id)!] : features()).map((f) => [f.id, f.status, f.shipped_at, pool.accepted_at, pledges().filter((x) => x.feature_id === f.id).map((x) => [x.status, x.collect_by, x.pool_id ? 'match' : '', x.livemode])]));
    assert.ok(['ended', 'withdrawn', 'declined', 'canceled'].includes(pool.status) || open, `L4: pool ${pool.id} still ${pool.status} (ends ${pool.ends_at}, live ${pool.livemode}): ${why()}\n${where()}`);
    // P4: after draining, a withdrawn pool owes nothing unmatched (every item shipped before the
    // withdrawal has its match row by now; one missing is a bug, never a reason to keep the card).
    const owedUnmatched = (pool.feature_id ? [store.getFeature(pool.feature_id)!] : features()).filter(
      (f) => pool.status === 'withdrawn' && f.status === 'shipped' && pool.accepted_at && pool.closed_at && f.shipped_at! > pool.accepted_at && f.shipped_at! < pool.closed_at && !pledges().some((x) => x.pool_id === pool.id && x.feature_id === f.id),
    );
    assert.deepEqual(owedUnmatched.map((f) => f.id), [], `L4 (P4): withdrawn pool ${pool.id} never matched items that shipped before its withdrawal: ${why()}\n${where()}`);
    // (Kept only while one of its matches is still being charged or waits on a pay link.)
    const waiting = pledges().some((x) => x.pool_id === pool.id && ['active', 'charging', 'action_required'].includes(x.status));
    if (['ended', 'withdrawn', 'declined', 'canceled'].includes(pool.status) && pool.payment_method_ref && !waiting) {
      assert.ok(pool.method_released_at || String(pool.last_error).startsWith('release_error'), `L4: closed pool ${pool.id} (${pool.status}, ${pool.last_error}, live=${pool.livemode}) card never let go; matches: ${JSON.stringify(pledges().filter((x) => x.pool_id === pool.id).map((x) => [x.status, x.last_error]))}\n${where()}`);
      if (pool.method_released_at) assert.equal(provider.methods.get(pool.payment_method_ref)?.attached, false, `L4: card still attached at the provider\n${where()}`);
    }
  }
  // M0: money is never silent. Every company invoice paid at the provider ended as that promise's
  // collected payment, or left a note the audit shows (paid twice, a different invoice, after release).
  for (const [ref, inv] of provider.companyInvoices) {
    if (inv.status !== 'paid') continue;
    const p = store.getPledge(inv.pledgeId)!;
    // …or the maintainer released it while the invoice could not be withdrawn from here (other keys),
    // and was told to void it in the provider's dashboard: flagged in the audit too, never silent.
    const noted = /^(paid_twice|paid_different_invoice|paid_after_release)|not withdrawn here/.test(String(p.last_error));
    assert.ok((p.status === 'collected' && p.pay_link_ref === ref) || noted, `M0: invoice ${ref} paid, but promise ${p.id} is ${p.status} with no note (last_error=${p.last_error}, pay_link_ref=${p.pay_link_ref}, closed=${p.closed_at})\n${where()}`);
  }
  // I4: no live invoice the promise's record doesn't reference, unless the maintainer was told.
  for (const [ref, inv] of provider.companyInvoices) {
    if (inv.status !== 'draft' && inv.status !== 'open') continue;
    const p = store.getPledge(inv.pledgeId)!;
    const referenced = p.pay_link_ref === ref && ['invoicing', 'invoiced', 'unpaid'].includes(p.status);
    const flagged = /not withdrawn here|could not check for an unrecorded invoice/.test(String(p.last_error));
    assert.ok(referenced || flagged, `I4: live invoice ${ref} (${inv.status}) untracked by promise ${p.id} (${p.status}, pay_link_ref=${p.pay_link_ref}, last_error=${p.last_error})\n${where()}`);
  }
  return {
    calls: provider.calls.length,
    pledges: pledges().length,
    payments: pledges().reduce((a, p) => a + provider.paymentsFor(p.id), 0),
    released: released.size,
    promises: promises.length,
    invoices: provider.companyInvoices.size,
    invoicesPaid: [...provider.companyInvoices.values()].filter((v) => v.status === 'paid').length,
    promisesReleased: promises.filter((p) => p.status === 'released').length,
    promisesUnpaid: promises.filter((p) => p.status === 'unpaid').length,
    held: provider.stats.held,
    abandoned: provider.stats.abandoned,
    pools: store.pools.size,
    poolsAccepted: poolList().filter((x) => x.accepted_at).length,
    matches: pledges().filter((x) => x.pool_id && x.amount_cents >= 50).length,
    matchesCollected: pledges().filter((x) => x.pool_id && x.status === 'collected').length,
    matchesCapped: poolList().filter((x) => pledges().filter((m) => m.pool_id === x.id && m.status !== 'released').reduce((a, m) => a + m.amount_cents, 0) === x.cap_cents).length,
  };
}

async function many(policy: Policy, sequences: number, dedupe: 'adopt' | 'invoice-id' | 'none' = 'adopt', undoMs = 0, company = false, pools = false, steps = 90) {
  const t = { calls: 0, payments: 0, pledges: 0, released: 0, promises: 0, invoices: 0, invoicesPaid: 0, promisesReleased: 0, promisesUnpaid: 0, held: 0, abandoned: 0, pools: 0, poolsAccepted: 0, matches: 0, matchesCollected: 0, matchesCapped: 0 };
  for (let seed = 1; seed <= sequences; seed++) {
    const r = await runSequence(seed, steps, policy, dedupe, undoMs, company, pools);
    for (const k of Object.keys(t) as (keyof typeof t)[]) t[k] += r[k];
  }
  return t;
}

test('random event sequences keep S1–S9, L1–L2 (600 sequences × 90 steps, default policy)', async (t0) => {
  const t = await many(defaults, 600);
  t0.diagnostic(`coverage: ${JSON.stringify(t)}`);
  // The generator must actually reach the interesting paths, or the test proves nothing.
  assert.ok(t.pledges > 3000, `pledges made: ${t.pledges}`);
  assert.ok(t.calls > 400, `charge attempts: ${t.calls}`);
  assert.ok(t.payments > 300, `payments: ${t.payments}`);
  assert.ok(t.released > 500, `released: ${t.released}`);
});

test('the same properties hold with a ship undo window (charges wait; undone ships charge nobody)', async (t0) => {
  const t = await many(defaults, 300, 'adopt', 2 * HOUR);
  t0.diagnostic(`coverage: ${JSON.stringify(t)}`);
  assert.ok(t.payments > 100, `payments: ${t.payments}`);
});

test('the same properties hold with a PayPal-like provider (no charge lookup, invoice-id dedupe)', async () => {
  const t = await many(defaults, 300, 'invoice-id');
  assert.ok(t.payments > 100, `payments: ${t.payments}`);
});

test('with a provider that dedupes nothing, the engine alone never charges a pledge twice', async () => {
  const t = await many(defaults, 200, 'none');
  assert.ok(t.payments > 50, `payments: ${t.payments}`);
});

test('the same properties hold under the alternative policies', async () => {
  for (const alt of [
    { ...defaults, LATE_SHIP_CHARGES: true },
    { ...defaults, GOAL_ALL_OR_NOTHING: true },
    { ...defaults, DEADLINE_EXTENSION: 'release_all' as const },
    { ...defaults, FUNDER_CANCEL: 'never' as const },
  ]) {
    await many(alt, 150);
  }
});

test('a charge whose answer was lost, retried days later, is adopted, not repeated', async () => {
  const store = memoryStore();
  const provider = memoryRail(store);
  const t0 = new Date('2026-10-01T00:00:00Z');
  const time = followingClock(t0);
  const engine = time.follow(createEngine({ store, rails: singleRail(provider.rail), settings: testSettings(), clock: time.clock }));
  provider.attach(engine);
  store.features.set('f', { id: 'f', title: 'F', status: 'roadmap', hidden: false, goal_cents: null, deadline_at: null });
  engine.acceptFeature('f', { goalCents: 1000, now: t0 });
  const r = await engine.startPledge({ featureId: 'f', amountCents: 700, successUrl: () => '', cancelUrl: () => '', now: t0 });
  provider.completeCheckout(store.getPledge(r.pledgeId)!.checkout_ref!, 'ok');
  while (provider.webhooks.length) await provider.webhooks.shift()!.run();

  provider.loseNextChargeResponse();
  const shipped = await engine.shipFeature('f', 'https://example.com/v1', t0);
  assert.equal(shipped.errors, 1, 'the answer was lost');
  provider.webhooks.length = 0; // and the webhook never came either
  assert.equal(store.getPledge(r.pledgeId)!.status, 'charging');

  const later = new Date(t0.getTime() + 3 * DAY); // Stripe has forgotten the idempotency key by now
  await engine.chargeActive('f', later);
  assert.equal(provider.paymentsFor(r.pledgeId), 1, 'still exactly one payment');
  assert.equal([...provider.intents.values()].filter((i) => i.pledgeId === r.pledgeId).length, 1, 'no second PaymentIntent');
  assert.equal(store.getPledge(r.pledgeId)!.status, 'collected', 'reconciled from the provider’s own answer');
});

test('company promises keep I1–I3, S8′ and L3, alongside S1–S9 and L1–L2 (400 sequences × 90 steps)', async (t0) => {
  const t = await many(defaults, 400, 'adopt', 0, true);
  t0.diagnostic(`coverage: ${JSON.stringify(t)}`);
  assert.ok(t.promises > 1000, `promises made: ${t.promises}`);
  assert.ok(t.invoices > 100, `invoices made: ${t.invoices}`);
  assert.ok(t.invoicesPaid > 50, `invoices paid: ${t.invoicesPaid}`);
  assert.ok(t.promisesReleased > 300, `promises released: ${t.promisesReleased}`);
  assert.ok(t.promisesUnpaid > 10, `invoices that ended unpaid: ${t.promisesUnpaid}`);
  assert.ok(t.held > 10, `attempts held mid-step while other actions ran: ${t.held}`);
  assert.ok(t.abandoned > 3, `attempts that found their claim gone and stopped: ${t.abandoned}`);
});

test('company promises: the same with a ship undo window, and under the alternative policies', async () => {
  const w = await many(defaults, 200, 'adopt', 2 * HOUR, true);
  assert.ok(w.invoices > 50, `invoices with an undo window: ${w.invoices}`);
  for (const alt of [
    { ...defaults, LATE_SHIP_CHARGES: true },
    { ...defaults, GOAL_ALL_OR_NOTHING: true },
    { ...defaults, DEADLINE_EXTENSION: 'release_all' as const },
    { ...defaults, FUNDER_CANCEL: 'never' as const },
  ]) {
    await many(alt, 100, 'adopt', 0, true);
  }
});

test('matching pools keep M1–M4 and L4, alongside every other property (300 sequences × 140 steps)', async (t0) => {
  const t = await many(defaults, 300, 'adopt', 0, true, true, 140);
  t0.diagnostic(`coverage: ${JSON.stringify(t)}`);
  assert.ok(t.pools > 500, `match offers: ${t.pools}`);
  assert.ok(t.poolsAccepted > 200, `accepted: ${t.poolsAccepted}`);
  assert.ok(t.matches > 30, `matches made: ${t.matches}`);
  assert.ok(t.matchesCollected > 10, `matches collected: ${t.matchesCollected}`);
});

test('matching pools: the same with a ship undo window, and under the alternative policies', async () => {
  const w = await many(defaults, 150, 'adopt', 2 * HOUR, true, true, 140);
  assert.ok(w.matches > 10, `matches with an undo window: ${w.matches}`);
  for (const alt of [{ ...defaults, GOAL_ALL_OR_NOTHING: true }, { ...defaults, DEADLINE_EXTENSION: 'release_all' as const }, { ...defaults, FUNDER_CANCEL: 'never' as const }]) {
    await many(alt, 80, 'adopt', 0, true, true, 140);
  }
});
