/**
 * In-memory stand-ins for the core's two ports, used to test the engine with no server and no
 * database: a PledgeStore that keeps rows in Maps, and a PledgeRail that behaves like a
 * payment provider (saved methods, off-session charges that can succeed, decline, need
 * authentication, or lose their response; pay links; releases) and queues its "webhooks".
 */
import { DEFAULT_SETTINGS, InvoiceAbandoned, policy, type BillingDetails, type MatchLine, type MatchPool, type EngineSettings, type FundingState, type Pledge, type PledgeExpect, type PledgeQuery, type PledgeRail, type PledgeStore, type RailSource } from '../src/core';

/** The four policy rules by their policy.ts names (tests pick alternatives this way). */
export type Policy = { FUNDER_CANCEL: typeof policy.FUNDER_CANCEL; DEADLINE_EXTENSION: typeof policy.DEADLINE_EXTENSION; LATE_SHIP_CHARGES: boolean; GOAL_ALL_OR_NOTHING: boolean };

/**
 * Project settings for an engine under test: the given policy, a $1 minimum, deadlines from one
 * day (so short deadlines and expiry are exercised) and no ship undo window unless asked.
 */
export function testSettings(p: Partial<Policy> = {}, extra: Partial<EngineSettings> = {}): () => EngineSettings {
  const s: EngineSettings = {
    ...DEFAULT_SETTINGS,
    pledgeMinCents: 100,
    minDeadlineDays: 1,
    shipUndoMs: 0,
    funderCancel: p.FUNDER_CANCEL ?? policy.FUNDER_CANCEL,
    deadlineExtension: p.DEADLINE_EXTENSION ?? policy.DEADLINE_EXTENSION,
    lateShipCharges: p.LATE_SHIP_CHARGES ?? policy.LATE_SHIP_CHARGES,
    goalAllOrNothing: p.GOAL_ALL_OR_NOTHING ?? policy.GOAL_ALL_OR_NOTHING,
    ...extra,
  };
  return () => s;
}

export function memoryStore() {
  const features = new Map<string, FundingState>();
  const pledges = new Map<string, Pledge>();
  const matches = (p: Pledge, e: PledgeExpect) =>
    (!e.status || e.status.includes(p.status)) &&
    (!('rail' in e) || p.rail === e.rail) &&
    (!('pay_link_ref' in e) || p.pay_link_ref === e.pay_link_ref) &&
    (!('charge_attempted_at' in e) || p.charge_attempted_at === e.charge_attempted_at) &&
    (!('deadline_at' in e) || p.deadline_at === e.deadline_at) &&
    (!('accepted_at' in e) || p.accepted_at === e.accepted_at) &&
    (!('invoice_claim' in e) || (p.invoice_claim ?? null) === e.invoice_claim);
  /** Company promises' billing details, as the server keeps them in its own table. */
  const billing = new Map<string, BillingDetails>();

  const pools = new Map<string, MatchPool>();
  const lines: MatchLine[] = [];
  /** An invoice-funded pool's billing details, copied onto each of its match pledges. */
  const poolBilling = new Map<string, BillingDetails>();
  const store: PledgeStore & { features: typeof features; pledges: typeof pledges; billing: typeof billing; pools: typeof pools; lines: typeof lines; poolBilling: typeof poolBilling } = {
    features,
    pledges,
    billing,
    pools,
    lines,
    poolBilling,
    billingOf: (id) => billing.get(id),
    getPool: (id) => (pools.has(id) ? { ...pools.get(id)! } : undefined),
    insertPool: (p) => void pools.set(p.id, { ...p }),
    updatePool(id, expectStatus, patch) {
      const p = pools.get(id);
      if (!p || !expectStatus.includes(p.status)) return false;
      pools.set(id, { ...p, ...patch } as MatchPool);
      return true;
    },
    findPools: (q) => [...pools.values()].filter((p) => (!q.status || q.status.includes(p.status)) && (!q.projectId || p.project_id === q.projectId)).map((p) => ({ ...p })),
    insertMatchPledge(p, ls) {
      // The unique (pool, item) index.
      if ([...pledges.values()].some((x) => x.pool_id === p.pool_id && x.feature_id === p.feature_id)) return false;
      pledges.set(p.id, { ...p });
      lines.push(...ls.map((l) => ({ ...l })));
      const b = poolBilling.get(p.pool_id);
      if (p.collect_by === 'invoice' && b) billing.set(p.id, { ...b });
      return true;
    },
    matchLines: (q) => lines.filter((l) => (!q.poolId || l.pool_id === q.poolId) && (!q.matchPledgeId || l.match_pledge_id === q.matchPledgeId)).map((l) => ({ ...l })),
    findFeatures: (q) => [...features.values()].filter((f) => f.project_id === q.projectId).map((f) => ({ ...f })),
    getFeature: (id) => (features.has(id) ? { ...features.get(id)! } : undefined),
    updateFeature(id, expectStatus, patch) {
      const f = features.get(id);
      if (!f || !expectStatus.includes(f.status)) return false;
      features.set(id, { ...f, ...patch } as FundingState);
      return true;
    },
    featuresPastDeadline: (nowIso) =>
      [...features.values()]
        .filter((f) => f.status === 'accepted' && f.deadline_at && f.deadline_at < nowIso)
        .map((f) => f.id),
    featuresToSettle: (nowIso) =>
      [...features.values()].filter((f) => f.status === 'shipping' && f.charge_after && f.charge_after <= nowIso).map((f) => f.id),
    getPledge: (id) => (pledges.has(id) ? { ...pledges.get(id)! } : undefined),
    insertPledge: (p) => void pledges.set(p.id, { ...p }),
    updatePledge(id, expect, patch) {
      const p = pledges.get(id);
      if (!p || !matches(p, expect)) return false;
      pledges.set(id, { ...p, ...patch } as Pledge);
      return true;
    },
    findPledges: (q: PledgeQuery) =>
      [...pledges.values()]
        .filter(
          (p) =>
            (!q.featureId || p.feature_id === q.featureId) &&
            (!q.status || q.status.includes(p.status)) &&
            (!q.rail || p.rail === q.rail) &&
            (!q.paymentRef || p.payment_ref === q.paymentRef) &&
            (!q.createdBefore || p.created_at <= q.createdBefore) &&
            (!q.poolId || p.pool_id === q.poolId),
        )
        .map((p) => ({ ...p })),
  };
  return store;
}

/** ok: charges at once · slow: accepted but pending, settles later (eCheck, review) · auth / decline: fail. */
export type Behavior = 'ok' | 'slow' | 'auth' | 'decline';

export interface RailCall {
  kind: 'charge';
  pledgeId: string;
  amountCents: number;
  livemode: number;
  pledgeAmount: number;
  pledgeLivemode: number;
  shipUrl: string | null | undefined;
  /** What the engine's store said at the moment the provider was asked to charge. */
  featureStatus: string;
  shippedAt: string | null | undefined;
  /** When the ship's undo window closed (charges may not run before it). */
  chargeAfter: string | null;
  termsAtCharge: string;
  pledgeStatus: string;
  pledgeDeadline: string;
}

/** A provider with memory. `webhooks` are delivered by the test, in any order, any number of times. */
/**
 * `dedupe: 'adopt'` behaves like Stripe here: a second charge for a pledge returns the existing
 * PaymentIntent. `dedupe: 'invoice-id'` behaves like PayPal: no lookup, but a second order for the
 * same invoice id is refused (DUPLICATE_INVOICE_ID), which the rail reports as accepted-but-unknown.
 * `dedupe: 'none'` protects nothing: a second charge is a second payment. Only the engine can
 * prevent it (it must never re-charge a pledge that already has a payment id).
 */
export function memoryRail(store: PledgeStore, opts: { live?: boolean; dedupe?: 'adopt' | 'invoice-id' | 'none'; clock?: () => Date } = {}) {
  const clock = opts.clock ?? (() => new Date());
  const dedupe = opts.dedupe ?? 'adopt';
  let ready = true;
  let live = Boolean(opts.live);
  let n = 0;
  const id = (p: string) => `${p}_${++n}`;
  const sessions = new Map<string, { pledgeId: string; status: 'open' | 'complete' | 'expired' }>();
  const methods = new Map<string, { behavior: Behavior; attached: boolean; pledgeId: string }>();
  const intents = new Map<
    string,
    { pledgeId: string; amount: number; status: 'succeeded' | 'pending' | 'failed'; code?: string }
  >();
  const invoices = new Map<string, { pledgeId: string; amount: number; status: 'open' | 'paid' | 'void' }>();
  const calls: RailCall[] = [];
  /**
   * Company invoices, apart from failed-charge pay links, behaving no better than the real Stripe
   * rail can (src/rails/stripe.ts invoice()):
   *   - an object is found again only by what the real rail can use: the invoice id or customer id
   *     the engine recorded (retrieve; list by customer), a metadata search that sees only objects
   *     older than a minute (Stripe: "Don't use search in read-after-write flows"), or an
   *     idempotency key younger than 24 hours (Stripe prunes keys "at least 24 hours old");
   *   - a crash can land after the provider made an object and before the engine recorded it.
   * `invoiceCalls` records what the engine's store said at each call.
   */
  const companyInvoices = new Map<string, { pledgeId: string; amount: number; livemode: number; customer: string; createdAt: number; status: 'draft' | 'open' | 'paid' | 'void'; sends: number }>();
  const companyCustomers = new Map<string, { pledgeId: string; createdAt: number; email: string }>();
  const idempotency = new Map<string, { ref: string; at: number }>();
  const invoiceCalls: (Omit<RailCall, 'kind'> & { kind: 'invoice'; accepted: boolean; billingName: string | null })[] = [];
  let loseNextInvoice = false;
  /** 0: none; 1: after the customer is made; 2: after the invoice is made; 3: after it is finalized. Before the engine hears of it. */
  let crashNextInvoiceAt = 0;
  /**
   * Hold the next attempt at a step: 1 before the customer, 2 before the invoice, 3 before
   * finalizing, 4 before sending, 5 after the invoice exists but before it is recorded, 6 after the
   * customer exists but before it is recorded, 7 after sending but before the engine hears back.
   */
  let pauseNextInvoiceAt = 0;
  const paused: (() => void)[] = [];
  let searchDown = false;
  /** Hold the next payLinkStatus call (a slow provider answer inside a release). */
  let pauseNextStatus = false;
  const at0 = () => clock().getTime();
  /** How often the interleaving paths ran (the property test asserts they did). */
  const stats = { held: 0, abandoned: 0 };
  const DAY_MS = 86_400_000;
  const keyed = (k: string, now: number) => {
    const e = idempotency.get(k);
    return e && now - e.at < DAY_MS ? e.ref : undefined;
  };
  /** `lost()` runs if the test drops the webhook: the provider's own state still moves on. */
  const webhooks: { name: string; run: () => Promise<unknown>; lost?: () => void }[] = [];
  /** When set, the next charge is performed at the "provider" but its response is lost. */
  let loseNextResponse = false;
  /** When set, the next new charge's webhook is delivered before the API answer returns. */
  let earlyWebhook = false;
  /** When set, a retried charge first delivers the pledge's pending charge webhook. */
  let early = false;

  const rail: PledgeRail & Record<string, unknown> = {
    name: 'stripe',
    configured: () => ready,
    testMode: () => !live,
    save: {
      async start(p) {
        const cs = id('cs');
        sessions.set(cs, { pledgeId: p.pledgeId, status: 'open' });
        return { url: `https://pay.example/${cs}`, checkoutRef: cs, customerRef: id('cus') };
      },
      async abandon(ref) {
        const s = sessions.get(ref);
        if (s?.status === 'open') s.status = 'expired';
      },
    },
    collect: {
      async charge(p) {
        const pl = store.getPledge(p.pledgeId)!;
        const f = store.getFeature(pl.feature_id)!;
        calls.push({
          kind: 'charge',
          pledgeId: p.pledgeId,
          amountCents: p.amountCents,
          livemode: live ? 1 : 0,
          pledgeAmount: pl.amount_cents,
          pledgeLivemode: pl.livemode,
          shipUrl: f.ship_url,
          featureStatus: f.status,
          shippedAt: f.shipped_at,
          chargeAfter: f.charge_after ?? null,
          termsAtCharge: JSON.stringify(f.terms ?? null),
          pledgeStatus: pl.status,
          pledgeDeadline: pl.deadline_at,
        });
        if (early) {
          // The provider's webhook for an earlier charge of this pledge lands before our answer.
          early = false;
          const w = webhooks.findIndex((x) => x.name.endsWith(p.pledgeId) && x.name.startsWith('charge'));
          if (w >= 0) await webhooks.splice(w, 1)[0].run();
        }
        const prior = [...intents.entries()].find(([, v]) => v.pledgeId === p.pledgeId);
        if (prior && dedupe === 'adopt') {
          // Like the Stripe rail: adopt an existing charge for this pledge rather than make another.
          const [ref, v] = prior;
          return v.status === 'failed'
            ? { ok: false as const, code: v.code!, paymentRef: ref }
            : { ok: true as const, paymentRef: ref, settled: v.status === 'succeeded' };
        }
        if (prior && dedupe === 'invoice-id') {
          // Like PayPal: the provider refuses a second payment for the invoice id, without saying which.
          return { ok: true as const, paymentRef: `dup:${p.pledgeId}`, settled: false };
        }
        const m = methods.get(p.paymentMethodRef);
        if (!m?.attached) return { ok: false as const, code: 'resource_missing', paymentRef: null };
        const ref = id('pi');
        const status = m.behavior === 'ok' ? 'succeeded' : m.behavior === 'slow' ? 'pending' : 'failed';
        const code =
          m.behavior === 'auth' ? 'authentication_required' : m.behavior === 'decline' ? 'card_declined' : undefined;
        intents.set(ref, { pledgeId: p.pledgeId, amount: p.amountCents, status, code });
        webhooks.push({
          lost: () => {
            const intent = intents.get(ref)!;
            if (intent.status === 'pending') intent.status = 'succeeded';
          },
          name: `charge ${status === 'pending' ? 'settles' : status} ${p.pledgeId}`,
          run: () => {
            const intent = intents.get(ref)!;
            if (intent.status === 'pending') intent.status = 'succeeded'; // it settles when its webhook is sent
            return (rail.engine as Eng)[intent.status === 'succeeded' ? 'onChargeSucceeded' : 'onChargeFailed']({
              rail: rail.name,
              pledgeId: p.pledgeId,
              paymentRef: ref,
              code: code ?? '',
            } as never);
          },
        });
        if (loseNextResponse) {
          loseNextResponse = false;
          throw new Error('network: response lost');
        }
        if (earlyWebhook) {
          // The provider's webhook arrives before the API answer does.
          earlyWebhook = false;
          await webhooks.pop()!.run();
        }
        return status === 'failed'
          ? { ok: false as const, code: code!, paymentRef: ref }
          : { ok: true as const, paymentRef: ref, settled: status === 'succeeded' };
      },
      async status(ref) {
        const i = intents.get(ref);
        return i ? i.status : 'unknown';
      },
      async payLink(p) {
        const prior = [...invoices.entries()].find(([, v]) => v.pledgeId === p.pledgeId && v.status !== 'void');
        if (prior) return { url: `https://pay.example/${prior[0]}`, ref: prior[0] };
        const ref = id('in');
        invoices.set(ref, { pledgeId: p.pledgeId, amount: p.amountCents, status: 'open' });
        return { url: `https://pay.example/${ref}`, ref };
      },
      async payLinkStatus(ref) {
        if (pauseNextStatus) {
          pauseNextStatus = false;
          await new Promise<void>((go) => paused.push(go));
        }
        const inv = invoices.get(ref) ?? companyInvoices.get(ref);
        return inv?.status === 'paid' ? { paid: true as const, paymentRef: `pi_inv_${ref}` } : { paid: false as const };
      },
      async invoice(p) {
        const pl = store.getPledge(p.pledgeId)!;
        const f = store.getFeature(pl.feature_id)!;
        invoiceCalls.push({
          kind: 'invoice',
          pledgeId: p.pledgeId,
          amountCents: p.amountCents,
          livemode: live ? 1 : 0,
          pledgeAmount: pl.amount_cents,
          pledgeLivemode: pl.livemode,
          shipUrl: f.ship_url,
          featureStatus: f.status,
          shippedAt: f.shipped_at,
          chargeAfter: f.charge_after ?? null,
          termsAtCharge: JSON.stringify(f.terms ?? null),
          pledgeStatus: pl.status,
          pledgeDeadline: pl.deadline_at,
          accepted: Boolean(pl.accepted_at),
          billingName: p.billing?.name ?? null,
        });
        const crashAt = crashNextInvoiceAt;
        crashNextInvoiceAt = 0;
        const crash = (stage: number) => {
          if (crashAt === stage) throw new Error(`process stopped (stage ${stage}), before the engine heard back`);
        };
        // A test may hold this attempt at a step, while other actions run (interleaving).
        const pauseAt = pauseNextInvoiceAt;
        pauseNextInvoiceAt = 0;
        const step = async (k: number) => {
          if (pauseAt === k) {
            stats.held++;
            await new Promise<void>((go) => paused.push(go));
          }
        };
        const abandon = (made: string | null) => (stats.abandoned++, new InvoiceAbandoned(made));
        const at = () => clock().getTime();
        let ref: string | undefined;
        let customer: string;
        if (p.invoiceRef) {
          // Resume the recorded one (retrieve by id). Gone (a deleted draft): say so.
          const inv = companyInvoices.get(p.invoiceRef);
          if (!inv) return { url: '', ref: p.invoiceRef, customerRef: p.customerRef ?? '', missing: true };
          if (inv.status === 'void') return { url: '', ref: p.invoiceRef, customerRef: inv.customer, voided: true };
          ref = p.invoiceRef;
          customer = inv.customer;
        } else {
          let found: [string, { customer: string }] | undefined;
          if (!p.customerRef && !p.safeWithoutSearch) {
            // A metadata search: sees only objects older than a minute; may be down.
            if (searchDown) throw new Error('search unavailable, and an earlier invoice cannot be ruled out');
            found = [...companyInvoices.entries()].find(([, v]) => v.pledgeId === p.pledgeId && v.status !== 'void' && at() - v.createdAt >= 60_000);
          }
          if (found) {
            ref = found[0];
            customer = found[1].customer;
          } else {
            await step(1);
            customer = p.customerRef ?? keyed(`${p.pledgeId}:customer:${p.billing.revision}`, at()) ?? '';
            if (!customer) {
              if (!p.remember.still()) throw abandon(null);
              customer = id('cus');
              companyCustomers.set(customer, { pledgeId: p.pledgeId, createdAt: at(), email: p.billing.email });
              idempotency.set(`${p.pledgeId}:customer:${p.billing.revision}`, { ref: customer, at: at() });
              await step(6); // the customer exists at the provider; not yet recorded
            }
            crash(1);
            if (!p.remember.customer(customer)) throw abandon(null);
            // List by the (recorded) customer, then the invoice's own idempotency key.
            ref = [...companyInvoices.entries()].find(([, v]) => v.pledgeId === p.pledgeId && v.customer === customer && v.status !== 'void')?.[0];
            const viaKey = keyed(`${p.pledgeId}:invoice:${p.billing.revision}`, at());
            if (!ref && viaKey && companyInvoices.get(viaKey)?.status !== 'void') ref = viaKey;
            if (!ref) {
              await step(2);
              if (!p.remember.still()) throw abandon(null);
              ref = id('in');
              companyInvoices.set(ref, { pledgeId: p.pledgeId, amount: p.amountCents, livemode: live ? 1 : 0, customer, createdAt: at(), status: 'draft', sends: 0 });
              idempotency.set(`${p.pledgeId}:invoice:${p.billing.revision}`, { ref, at: at() });
            }
          }
        }
        await step(5); // the invoice exists (made or found); not yet recorded
        crash(2);
        if (!p.remember.invoice(ref)) throw abandon(ref);
        const inv = companyInvoices.get(ref)!;
        if (inv.status === 'paid') return { url: `https://pay.example/${ref}`, ref, customerRef: customer, paid: { paymentRef: `pi_inv_${ref}` } };
        await step(3);
        if (inv.status === 'draft') {
          if (!p.remember.still()) throw abandon(ref);
          inv.status = 'open'; // finalize (and send)
        }
        crash(3);
        await step(4);
        if (!p.remember.still()) throw abandon(ref);
        inv.sends++; // "send": the company is emailed
        if (loseNextInvoice) {
          loseNextInvoice = false;
          throw new Error('network: invoice response lost');
        }
        await step(7); // sent; the answer hasn't reached the engine yet
        return { url: `https://pay.example/${ref}`, ref, customerRef: customer };
      },
      async findInvoices(pledgeId) {
        if (searchDown) throw new Error('search unavailable');
        const now = at0();
        return [...companyInvoices.entries()].filter(([, v]) => v.pledgeId === pledgeId && now - v.createdAt >= 60_000).map(([r, v]) => ({ ref: r, status: v.status }));
      },
      async withdrawPayLink(ref) {
        const company = companyInvoices.get(ref);
        if (company) {
          // A draft is deleted, an open invoice voided (Stripe's two ways); already void: done; paid can't be withdrawn.
          if (company.status === 'void') return;
          if (company.status === 'draft' || company.status === 'open') return void (company.status = 'void');
          throw new Error(`cannot void ${company.status}`);
        }
        const inv = invoices.get(ref);
        if (inv?.status !== 'open') throw new Error(`cannot void ${inv?.status}`);
        inv.status = 'void';
      },
    },
    async release({ paymentMethodRef }) {
      const m = methods.get(paymentMethodRef);
      if (m) m.attached = false;
    },
  };

  type Eng = import('../src/core').Engine;
  return {
    rail,
    calls,
    webhooks,
    intents,
    invoices,
    companyInvoices,
    invoiceCalls,
    methods,
    sessions,
    loseNextInvoiceResponse() {
      loseNextInvoice = true;
    },
    /** The process stops partway through the next invoice, before the engine records what was made. */
    crashNextInvoice(stage: 1 | 2 | 3) {
      crashNextInvoiceAt = stage;
    },
    /**
     * Liveness phase only. The run ends with three final sweeps; a one-off fault armed by the run's
     * last random steps would otherwise land on one of them, and a promise caught by it under the
     * other mode's keys can need a fourth sweep that the harness never runs (a deployment's hourly
     * sweep would). Clearing it tests liveness, not the harness's sweep count; every fault inside
     * the run still lands.
     */
    clearInvoiceFaults() {
      loseNextInvoice = false;
      crashNextInvoiceAt = 0;
      pauseNextInvoiceAt = 0;
      searchDown = false;
    },
    /** The next invoice attempt waits at step k until resumed (other actions run meanwhile). */
    pauseNextInvoice(k: 1 | 2 | 3 | 4 | 5 | 6 | 7) {
      pauseNextInvoiceAt = k;
    },
    /** No further attempt will be held (a held one stays held until resumed). */
    cancelPause() {
      pauseNextInvoiceAt = 0;
    },
    /** Let the attempt held longest go on (one at a time, to choose the order). */
    resumeFirst() {
      paused.shift()?.();
    },
    companyCustomers,
    /** Let every held attempt go on. */
    resumePaused() {
      for (const go of paused.splice(0)) go();
    },
    pausedCount: () => paused.length,
    pauseNextStatusCheck() {
      pauseNextStatus = true;
    },
    stats,
    setSearchDown(v: boolean) {
      searchDown = v;
    },
    /** The company pays its invoice: by card or bank on the hosted page, or out of band (no PaymentIntent). */
    payCompanyInvoice(ref: string, outOfBand = false) {
      const inv = companyInvoices.get(ref);
      if (!inv || inv.status !== 'open') return false;
      inv.status = 'paid';
      webhooks.push({
        name: `company invoice paid ${inv.pledgeId}`,
        run: () => (rail.engine as Eng).onPayLinkPaid({ rail: rail.name, pledgeId: inv.pledgeId, payLinkRef: ref, paymentRef: outOfBand ? null : `pi_inv_${ref}` }),
      });
      return true;
    },
    /** The maintainer voids a company invoice in their provider dashboard. */
    voidCompanyInvoice(ref: string) {
      const inv = companyInvoices.get(ref);
      if (!inv || inv.status !== 'open') return false;
      inv.status = 'void';
      webhooks.push({ name: `company invoice voided ${inv.pledgeId}`, run: async () => (rail.engine as Eng).onInvoiceVoided({ rail: rail.name, pledgeId: inv.pledgeId, invoiceRef: ref }) });
      return true;
    },
    attach(engine: Eng) {
      rail.engine = engine;
    },
    setReady(v: boolean) {
      ready = v;
    },
    /** The operator swaps test keys for live ones (or back). */
    setLive(v: boolean) {
      live = v;
    },
    loseNextChargeResponse() {
      loseNextResponse = true;
    },
    webhookBeforeAnswer() {
      earlyWebhook = true;
      early = true;
    },
    /** The pledger saves a card on the provider page; the provider queues its webhook. */
    completeCheckout(session: string, behavior: Behavior) {
      const s = sessions.get(session);
      if (!s || s.status !== 'open') return false;
      s.status = 'complete';
      const pm = id('pm');
      methods.set(pm, { behavior, attached: true, pledgeId: s.pledgeId });
      webhooks.push({
        name: `setup saved ${s.pledgeId}`,
        run: () =>
          (rail.engine as Eng).onSetupSaved({
            rail: rail.name,
            pledgeId: s.pledgeId,
            checkoutRef: session,
            customerRef: null,
            setupRef: id('seti'),
            paymentMethodRef: pm,
            email: 'f@example.test',
          }),
      });
      return true;
    },
    expireCheckout(session: string) {
      const s = sessions.get(session);
      if (!s || s.status !== 'open') return false;
      s.status = 'expired';
      webhooks.push({
        name: `setup expired ${s.pledgeId}`,
        run: async () => (rail.engine as Eng).onSetupAbandoned({ rail: rail.name, pledgeId: s.pledgeId }),
      });
      return true;
    },
    payInvoice(ref: string) {
      const inv = invoices.get(ref);
      if (!inv || inv.status !== 'open') return false;
      inv.status = 'paid';
      webhooks.push({
        name: `invoice paid ${inv.pledgeId}`,
        run: () =>
          (rail.engine as Eng).onPayLinkPaid({
            rail: rail.name,
            pledgeId: inv.pledgeId,
            payLinkRef: ref,
            paymentRef: `pi_inv_${ref}`,
          }),
      });
      return true;
    },
    /** Money that actually moved for a pledge: succeeded intents + paid invoices. */
    paymentsFor(pledgeId: string) {
      return (
        [...intents.values()].filter((v) => v.pledgeId === pledgeId && v.status !== 'failed').length +
        [...invoices.values()].filter((v) => v.pledgeId === pledgeId && v.status === 'paid').length +
        [...companyInvoices.values()].filter((v) => v.pledgeId === pledgeId && v.status === 'paid').length
      );
    },
  };
}

export const singleRail = (rail: PledgeRail): RailSource => ({
  pick: (name) => (!name || name === rail.name ? rail : undefined),
  byName: (name) => (name === rail.name ? rail : undefined),
});

/**
 * A test's clock for the engine: it stands at the time of the last engine call the test made with
 * an explicit `now` (a Date argument, or `{ now }` in an options or event object), starting at
 * `start`. Provider webhooks the test delivers afterwards carry no time of their own, so the engine
 * reads this clock and they happen "at that moment", never at the real date the suite runs on.
 *
 *   const c = followingClock(T0);
 *   const engine = c.follow(createEngine({ ..., clock: c.clock }));
 */
export function followingClock(start: Date) {
  let now = start;
  const seen = (v: unknown) => {
    if (v instanceof Date) now = v;
    else if (v && typeof v === 'object' && (v as { now?: unknown }).now instanceof Date) now = (v as { now: Date }).now;
  };
  return {
    clock: () => now,
    set: (d: Date) => {
      now = d;
    },
    /** The engine, with every method noting the time it was called at. */
    follow<E extends object>(engine: E): E {
      return new Proxy(engine, {
        get(target, key, receiver) {
          const v = Reflect.get(target, key, receiver);
          return typeof v === 'function' ? (...args: unknown[]) => (args.forEach(seen), v.apply(target, args)) : v;
        },
      });
    },
  };
}
