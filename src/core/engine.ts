import { addDays, computeMatch, CoreError, endOfUtcDay, startedInTime, DEFAULT_INVOICE_DUE_DAYS, DEFAULT_INVOICE_GRACE_DAYS, iso, PLEDGED_STATUSES, pledgesAllowed, pledgesOpen, publicUrl, RELEASABLE_STATUSES, MIN_MATCH_CENTS, POOL_FINAL, towardGoal, type FundingMode, type MatchPool, type FundingState, type Pledge, type PledgeStatus, type Terms } from './model';
import { InvoiceAbandoned, type Notifier, type PledgeNotice, type PledgeStore, type RailSource } from './ports';
import * as defaultPolicy from './policy';
import { CARD_CONSENT_MAX, companyConsent, matchConsent, pledgeConsent } from './terms';

/**
 * A project's funding settings as they are now. The money rules among them are frozen onto a
 * request when it is accepted (Terms); the rest apply at the moment they are used.
 */
export interface EngineSettings {
  /** Who charges the card, as named in the consent text. */
  merchant: string;
  fundingMode: FundingMode;
  pledgeMinCents: number;
  pledgeMaxCents: number;
  defaultDeadlineDays: number;
  minDeadlineDays: number;
  maxDeadlineDays: number;
  allowPerItemDeadline: boolean;
  /** After "shipped", charges wait this long, so a wrong ship can be undone (0 = charge at once). */
  shipUndoMs: number;
  funderCancel: Terms['funderCancel'];
  deadlineExtension: Terms['deadlineExtension'];
  lateShipCharges: boolean;
  goalAllOrNothing: boolean;
  /** Days a pledger has to pay the link sent when the ship-time charge fails. */
  payLinkDays: number;
  /** An unfinished checkout older than this is abandoned by the sweep. */
  abandonAfterMs: number;
  /** A charge that never got an answer is retried (reconciled) only after this lease. */
  chargeRetryAfterMs: number;
  /** A pay-link creation that never finished may be taken over after this long. */
  payLinkClaimStaleMs: number;
  maxShipUrl: number;
  maxCloseReason: number;
  /** Companies may promise to pay an invoice if it ships (needs a rail that can invoice). */
  companyPledges: boolean;
  companyMinCents: number;
  companyMaxCents: number;
  /** A company invoice is due this many days after it is sent (frozen onto each promise as it is made). */
  invoiceDueDays: number;
  /** Days after the due date before an unpaid invoice shows as unpaid (frozen onto each promise). */
  invoiceGraceDays: number;
  /** After this many failed attempts at the provider, a promise stops retrying and waits for the maintainer. */
  invoiceMaxAttempts: number;
  /** Sponsors may offer to match small pledges (off by default; the maintainer turns it on with the passkey). */
  matching: boolean;
  /** One match offer's total cap, in cents. */
  poolMinCents: number;
  poolMaxCents: number;
}

export const DEFAULT_SETTINGS: EngineSettings = {
  merchant: 'the maintainer',
  fundingMode: 'both',
  pledgeMinCents: 500,
  pledgeMaxCents: 100_000,
  defaultDeadlineDays: 90,
  minDeadlineDays: 14,
  maxDeadlineDays: 365,
  allowPerItemDeadline: true,
  shipUndoMs: 3_600_000,
  funderCancel: defaultPolicy.FUNDER_CANCEL,
  deadlineExtension: defaultPolicy.DEADLINE_EXTENSION,
  lateShipCharges: defaultPolicy.LATE_SHIP_CHARGES,
  goalAllOrNothing: defaultPolicy.GOAL_ALL_OR_NOTHING,
  payLinkDays: 7,
  abandonAfterMs: 2 * 3_600_000,
  chargeRetryAfterMs: 5 * 60_000,
  payLinkClaimStaleMs: 10 * 60_000,
  maxShipUrl: 2000,
  maxCloseReason: 1000,
  companyPledges: false,
  companyMinCents: 25_000,
  companyMaxCents: 2_500_000,
  invoiceDueDays: DEFAULT_INVOICE_DUE_DAYS,
  invoiceGraceDays: DEFAULT_INVOICE_GRACE_DAYS,
  invoiceMaxAttempts: 6,
  matching: false,
  poolMinCents: 10_000,
  poolMaxCents: 5_000_000,
};

export interface ChargeSummary {
  submitted: number;
  action_required: number;
  errors: number;
  released: number;
  /** Company invoices sent (or adopted) in this run. */
  invoiced?: number;
}

export interface EngineDeps {
  store: PledgeStore;
  rails: RailSource;
  /** The request's project settings, now. */
  settings?: (projectId?: string | null) => EngineSettings;
  notifier?: Notifier;
  newId?: () => string;
  /**
   * The secret in a funder's manage link, derived from the pledge id (the server uses an HMAC with
   * its own key, so no link is ever stored). The default keeps random ones in memory, for tests.
   */
  manageToken?: (pledgeId: string) => string;
  /**
   * The engine's one clock: every operation called without an explicit `now` (provider webhooks,
   * the sweep on its timer, a funder's cancel) reads it once and uses that same instant for every
   * comparison it makes (deadlines, the undo window, pay-link due dates and stale claims). The
   * server uses the real clock; a test passes its own, so no outcome depends on the day it runs.
   */
  clock?: () => Date;
}

/** Stripe: "Under normal operating conditions, data is searchable in less than a minute." Doubled. */
const SEARCH_LAG_MS = 2 * 60_000;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 400);
const CREATING = 'creating@';
const randomToken = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), (x) => x.toString(16).padStart(2, '0')).join('');
const memoryTokens = () => {
  const m = new Map<string, string>();
  return (id: string) => m.get(id) ?? (m.set(id, randomToken()), m.get(id)!);
};
/** Compare without an early exit (the token is random; this just avoids a timing hint). */
const sameToken = (a: string, b: string) => {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
};

export function createEngine(deps: EngineDeps) {
  const { store, rails } = deps;
  const settings = deps.settings ?? (() => DEFAULT_SETTINGS);
  const notifier: Notifier = deps.notifier ?? { send: async () => ({ delivered: false }) };
  const newId = deps.newId ?? (() => crypto.randomUUID());
  const manageToken = deps.manageToken ?? memoryTokens();
  const clock = deps.clock ?? (() => new Date());

  /** Freeze what funders agree to, from the project's settings now. */
  const freeze = (s: EngineSettings, f: FundingState): Terms => ({
    funderCancel: s.funderCancel,
    deadlineExtension: s.deadlineExtension,
    lateShipCharges: s.lateShipCharges,
    goalAllOrNothing: s.goalAllOrNothing,
    goalCountsPromises: true,
    payLinkDays: s.payLinkDays,
    title: f.title,
    body: f.body ?? null,
  });
  /** A request's frozen terms (a row accepted before terms existed reads today's settings, but keeps the goal rule of its day: cards only). */
  const termsOf = (f: FundingState): Terms => f.terms ?? { ...freeze(settings(f.project_id), f), goalCountsPromises: false };
  /** The all-or-nothing goal a consent text names, or null when the goal is only a price signal. */
  const goalOf = (f: FundingState) => {
    const t = termsOf(f);
    return t.goalAllOrNothing && f.goal_cents != null ? { cents: f.goal_cents, countsPromises: Boolean(t.goalCountsPromises) } : null;
  };
  const termsOfPledge = (p: Pledge) => {
    const f = store.getFeature(p.feature_id);
    return f ? termsOf(f) : freeze(settings(), { id: '', title: '', status: 'accepted', hidden: false, goal_cents: null, deadline_at: null });
  };

  const note = (id: string, error: string) => store.updatePledge(id, {}, { last_error: error.slice(0, 500) });
  const liveOf = (rail: { testMode(): boolean }) => (rail.testMode() ? 0 : 1);
  /** The mode the board shows. The server refuses to run rails in different modes side by side. */
  const liveNow = () => {
    const r = rails.pick();
    return r ? liveOf(r) : 0;
  };

  /**
   * Let the saved method go at the provider: permanent there, the second guard for S3. A failure is
   * noted after the reason the pledge is over, never in its place.
   */
  async function releaseMethod(pledgeId: string) {
    const p = store.getPledge(pledgeId);
    // A match rides on its pool's card, which serves every item it matches: the pool lets it go.
    if (!p?.payment_method_ref || p.pool_id) return;
    try {
      const rail = rails.byName(p.rail);
      if (!rail?.configured()) throw new Error('rail_unavailable');
      if (liveOf(rail) !== p.livemode) {
        // Saved under the other mode's keys: this provider account has never heard of it. A test card is
        // nobody's money, so only a real one left on file is worth a note.
        if (!p.livemode) return;
        throw new Error('saved_in_live_mode');
      }
      await rail.release({ paymentMethodRef: p.payment_method_ref, customerRef: p.customer_ref });
    } catch (e) {
      const why = store.getPledge(p.id)?.last_error;
      note(p.id, `${why ? `${why}; ` : ''}release_error: ${errText(e)}`);
    }
  }

  /**
   * active (a saved card) or promised (a company promise) → released: never charged or invoiced,
   * then let any saved method go. False if it was neither.
   */
  async function release(p: Pledge, why: string, now: Date) {
    if (!store.updatePledge(p.id, { status: RELEASABLE_STATUSES }, { status: 'released', closed_at: iso(now), last_error: why })) return false;
    await releaseMethod(p.id);
    return true;
  }

  async function releaseAll(featureId: string, why: string, now: Date) {
    let n = 0;
    for (const p of store.findPledges({ featureId, status: RELEASABLE_STATUSES })) if (await release(p, why, now)) n++;
    return n;
  }

  const abandonSetup = (rail: string, checkoutRef: string) => rails.byName(rail)?.save.abandon?.(checkoutRef).catch(() => {});

  /** pending → canceled: an unfinished checkout is closed, here and at the provider. */
  async function cancelCheckout(p: Pledge, now: Date) {
    if (!store.updatePledge(p.id, { status: ['pending'] }, { status: 'canceled', closed_at: iso(now) })) return false;
    if (p.checkout_ref) await abandonSetup(p.rail, p.checkout_ref);
    return true;
  }

  async function cancelPending(featureId: string, now: Date) {
    let n = 0;
    for (const p of store.findPledges({ featureId, status: ['pending'] })) if (await cancelCheckout(p, now)) n++;
    return n;
  }

  // ─── The maintainer's decisions ────────────────────────────────────────────────────────────

  /**
   * Accept a request and set its price and deadline, freezing the terms funders will agree to.
   * Opens it for pledges. A staged request is promoted and accepted in one step.
   */
  function acceptFeature(id: string, opts: { goalCents: number; days?: number; now?: Date }) {
    const now = opts.now ?? clock();
    const f = store.getFeature(id);
    if (!f) throw new CoreError(404, 'feature_not_found');
    const s = settings(f.project_id);
    if (!pledgesAllowed(s.fundingMode)) throw new CoreError(409, 'pledges_off_in_this_funding_mode', { mode: s.fundingMode });
    if (f.hidden) throw new CoreError(409, 'feature_hidden');
    const goal = Math.round(Number(opts.goalCents));
    if (!Number.isFinite(goal) || goal < 100) throw new CoreError(400, 'goal_min_100_cents');
    if (opts.days !== undefined && !s.allowPerItemDeadline && Math.round(Number(opts.days)) !== s.defaultDeadlineDays) {
      throw new CoreError(400, 'per_item_deadline_off', { days: s.defaultDeadlineDays });
    }
    const days = opts.days === undefined ? s.defaultDeadlineDays : Math.round(Number(opts.days));
    if (!Number.isFinite(days) || days < s.minDeadlineDays || days > s.maxDeadlineDays) {
      throw new CoreError(400, 'days_out_of_range', { min: s.minDeadlineDays, max: s.maxDeadlineDays });
    }
    const open = ['staged', 'roadmap', 'accepted'];
    if (!open.includes(f.status)) throw new CoreError(409, 'not_open', { status: f.status });
    // Once anyone holds a saved pledge, the price and deadline are the terms they agreed to.
    // (Unfinished checkouts don't lock it: if the terms change under them, they are released.)
    // An accepted company promise locks them too; one the maintainer hasn't accepted doesn't (a
    // stranger's form must not be able to freeze the price), and is released below instead.
    if (
      f.status === 'accepted' &&
      (store.findPledges({ featureId: id, status: [...PLEDGED_STATUSES, 'collected'] }).length ||
        store.findPledges({ featureId: id, status: ['promised'] }).some((p) => p.accepted_at))
    ) {
      throw new CoreError(409, 'terms_locked_by_pledges');
    }
    const patch = { status: 'accepted' as const, goal_cents: goal, deadline_at: iso(addDays(now, days)), terms: freeze(s, f), accepted_at: iso(now), closed_at: null, close_reason: null };
    if (!store.updateFeature(id, [f.status], patch)) throw new CoreError(409, 'not_open');
    // Re-pricing: an unfinished checkout was started under the old terms. It is closed here, and
    // stays closed even if its pledger completes it (onSetupSaved).
    for (const p of f.status === 'accepted' ? store.findPledges({ featureId: id, status: ['pending'] }) : []) {
      if (store.updatePledge(p.id, { status: ['pending'] }, { status: 'canceled', closed_at: iso(now), last_error: 'terms_changed' }) && p.checkout_ref) void abandonSetup(p.rail, p.checkout_ref);
    }
    for (const p of f.status === 'accepted' ? store.findPledges({ featureId: id, status: ['promised'] }) : []) {
      store.updatePledge(p.id, { status: ['promised'], accepted_at: null }, { status: 'released', closed_at: iso(now), last_error: 'terms_changed' });
    }
    return store.getFeature(id)!;
  }

  /** RULE 2: extend an accepted request's deadline; funders are told and may cancel. */
  async function extendDeadline(id: string, opts: { days: number; manageUrl: (p: Pledge) => string; now?: Date }) {
    const now = opts.now ?? clock();
    const f = store.getFeature(id);
    if (!f) throw new CoreError(404, 'feature_not_found');
    const s = settings(f.project_id);
    const rule = termsOf(f).deadlineExtension;
    if (rule === 'forbid') throw new CoreError(403, 'extension_not_allowed');
    if (f.status !== 'accepted' || !f.deadline_at) throw new CoreError(409, 'not_accepted', { status: f.status });
    if (Date.parse(f.deadline_at) <= now.getTime()) throw new CoreError(409, 'deadline_passed');
    const days = Math.round(Number(opts.days));
    const next = addDays(new Date(f.deadline_at), days);
    if (!Number.isFinite(days) || days < 1 || next.getTime() > addDays(now, s.maxDeadlineDays).getTime()) {
      throw new CoreError(400, 'days_out_of_range', { min: 1, max_total_days: s.maxDeadlineDays });
    }
    const newDeadline = iso(next);
    if (!store.updateFeature(id, ['accepted'], { deadline_at: newDeadline })) throw new CoreError(409, 'not_accepted');

    const out = { deadline_at: newDeadline, notified: 0, awaiting_delivery: 0, released: 0 };
    for (const p of store.findPledges({ featureId: id, status: RELEASABLE_STATUSES })) {
      // A promise the maintainer hasn't accepted is never emailed: it keeps the deadline it saw, and
      // is released at it unless accepted and told first (S9).
      if (p.pool_id) continue; // a match is made after its item ships; never a funder of an open item
      if (p.collect_by === 'invoice' && !p.accepted_at && rule !== 'release_all') continue;
      if (rule === 'release_all') {
        if (await release(p, 'deadline_extended', now)) out.released++;
        continue;
      }
      // keep_and_notify: the pledge moves to the new deadline only once its funder was actually
      // told. Until then it keeps the deadline they agreed to (a ship after it releases, never charges).
      const notice = { kind: 'deadline_extended' as const, company: p.collect_by === 'invoice', pledgeId: p.id, email: p.email, featureTitle: f.title, amountCents: p.amount_cents, oldDeadline: p.deadline_at, newDeadline, manageUrl: opts.manageUrl(p) };
      const r = await notifier.send(notice).catch((e) => (note(p.id, `notify_error: ${errText(e)}`), { delivered: false }));
      if (r.delivered && applyExtension(p.id, p.deadline_at, newDeadline)) out.notified++;
      else out.awaiting_delivery++;
    }
    // Unfinished checkouts keep the old deadline; if they complete, the terms no longer match and
    // they are released (onSetupSaved).
    return out;
  }

  /**
   * The funder has been told about an extension (by email, or by hand and ticked off): the pledge
   * now runs to the new deadline. Only a still-active pledge still on the old deadline, and never
   * past the request's own.
   */
  function applyExtension(pledgeId: string, fromDeadline: string, toDeadline: string) {
    const p = store.getPledge(pledgeId);
    const f = p && store.getFeature(p.feature_id);
    if (!p || !f || f.status !== 'accepted' || !f.deadline_at || Date.parse(toDeadline) > Date.parse(f.deadline_at)) return false;
    return store.updatePledge(pledgeId, { status: RELEASABLE_STATUSES, deadline_at: fromDeadline }, { deadline_at: toDeadline });
  }

  // ─── Pledging ──────────────────────────────────────────────────────────────────────────────

  /** Open a provider page that saves a payment method for this pledge. Charges nothing. */
  async function startPledge(input: {
    featureId: string;
    amountCents: number;
    rail?: string | null;
    successUrl: (p: { id: string; manageToken: string; rail: string }) => string;
    cancelUrl: (p: { id: string; manageToken: string; rail: string }) => string;
    now?: Date;
  }): Promise<{ pledgeId: string; manageToken: string; url: string }> {
    const now = input.now ?? clock();
    const rail = rails.pick(input.rail);
    if (!rail) throw new CoreError(input.rail ? 400 : 503, input.rail ? 'rail_not_available' : 'pledges_not_configured');
    const f = store.getFeature(input.featureId);
    if (!f || f.hidden) throw new CoreError(404, 'feature_not_found');
    const s = settings(f.project_id);
    if (!pledgesAllowed(s.fundingMode)) throw new CoreError(409, 'pledges_off_in_this_funding_mode', { mode: s.fundingMode });
    if (f.status !== 'accepted' || !f.deadline_at) throw new CoreError(409, 'not_accepting_pledges', { status: f.status });
    if (!pledgesOpen(f, now)) throw new CoreError(409, 'deadline_passed');
    const amount = Math.round(Number(input.amountCents));
    if (!Number.isFinite(amount) || amount < s.pledgeMinCents || amount > s.pledgeMaxCents) {
      throw new CoreError(400, 'amount_out_of_range', { min_cents: s.pledgeMinCents, max_cents: s.pledgeMaxCents });
    }
    const t = termsOf(f);
    const consent = pledgeConsent({ merchant: s.merchant, amountCents: amount, featureTitle: t.title, deadlineAt: f.deadline_at, payLinkDays: t.payLinkDays, goal: goalOf(f) });
    const p: Pledge = {
      ...{ checkout_ref: null, customer_ref: null, setup_ref: null, payment_method_ref: null, payment_ref: null, pay_link_ref: null },
      ...{ pay_link_url: null, pay_link_due_at: null, email: null, last_error: null, activated_at: null, charge_attempted_at: null, collected_at: null, closed_at: null },
      collect_by: 'card',
      accepted_at: null,
      id: newId(),
      feature_id: f.id,
      amount_cents: amount,
      currency: 'usd',
      status: 'pending',
      rail: rail.name,
      livemode: liveOf(rail),
      deadline_at: f.deadline_at,
      created_at: iso(now),
      consent_text: consent,
    };
    store.insertPledge(p);
    try {
      const links = { id: p.id, manageToken: manageToken(p.id), rail: p.rail };
      const r = await rail.save.start({ pledgeId: p.id, amountCents: amount, featureTitle: t.title, consentText: consent, successUrl: input.successUrl(links), cancelUrl: input.cancelUrl(links) });
      store.updatePledge(p.id, {}, { checkout_ref: r.checkoutRef, customer_ref: r.customerRef ?? null });
      return { pledgeId: p.id, manageToken: links.manageToken, url: r.url };
    } catch (e) {
      store.updatePledge(p.id, { status: ['pending'] }, { status: 'canceled', closed_at: iso(now), last_error: `start_failed: ${errText(e)}` });
      throw new CoreError(502, 'provider_error');
    }
  }

  // ─── Company promises: pay by invoice if it ships ─────────────────────────────────────────

  /**
   * A company promises to pay an invoice if this request ships. Nothing is saved at the provider
   * and nothing is invoiced now. It is recorded as `promised`, NOT accepted: it shows nowhere and
   * can't be invoiced until the maintainer accepts it (acceptCompanyPledge, passkey). The billing
   * details are the caller's to keep (store.billingOf reads them back at ship).
   */
  function startCompanyPledge(input: { featureId: string; amountCents: number; email: string; rail?: string | null; now?: Date }): { pledgeId: string; manageToken: string } {
    const now = input.now ?? clock();
    const rail = rails.pick(input.rail ?? null);
    if (!rail?.collect.invoice) throw new CoreError(503, 'company_pledges_not_available');
    const f = store.getFeature(input.featureId);
    if (!f || f.hidden) throw new CoreError(404, 'feature_not_found');
    const s = settings(f.project_id);
    if (!pledgesAllowed(s.fundingMode)) throw new CoreError(409, 'pledges_off_in_this_funding_mode', { mode: s.fundingMode });
    if (!s.companyPledges) throw new CoreError(409, 'company_pledges_off');
    if (f.status !== 'accepted' || !f.deadline_at) throw new CoreError(409, 'not_accepting_pledges', { status: f.status });
    if (!pledgesOpen(f, now)) throw new CoreError(409, 'deadline_passed');
    const amount = Math.round(Number(input.amountCents));
    if (!Number.isFinite(amount) || amount < s.companyMinCents || amount > s.companyMaxCents) {
      throw new CoreError(400, 'amount_out_of_range', { min_cents: s.companyMinCents, max_cents: s.companyMaxCents });
    }
    const email = String(input.email ?? '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) throw new CoreError(400, 'email_required');
    const t = termsOf(f);
    const consent = companyConsent({ merchant: s.merchant, amountCents: amount, featureTitle: t.title, deadlineAt: f.deadline_at, email, dueDays: s.invoiceDueDays, goal: goalOf(f) });
    const p: Pledge = {
      ...{ checkout_ref: null, customer_ref: null, setup_ref: null, payment_method_ref: null, payment_ref: null, pay_link_ref: null },
      ...{ pay_link_url: null, pay_link_due_at: null, last_error: null, activated_at: null, charge_attempted_at: null, collected_at: null, closed_at: null },
      id: newId(),
      feature_id: f.id,
      amount_cents: amount,
      currency: 'usd',
      status: 'promised',
      collect_by: 'invoice',
      accepted_at: null,
      invoice_due_days: s.invoiceDueDays,
      invoice_grace_days: s.invoiceGraceDays,
      rail: rail.name,
      livemode: liveOf(rail),
      email,
      deadline_at: f.deadline_at,
      created_at: iso(now),
      consent_text: consent,
    };
    store.insertPledge(p);
    return { pledgeId: p.id, manageToken: manageToken(p.id) };
  }

  /**
   * THE MAINTAINER (passkey) accepts a company promise: it now shows on the board as promised,
   * and is invoiced if the request ships. Only a promise still waiting, on a request still open.
   */
  function acceptCompanyPledge(pledgeId: string, now = clock()) {
    const p = store.getPledge(pledgeId);
    if (!p || p.collect_by !== 'invoice' || p.pool_id) throw new CoreError(404, 'pledge_not_found');
    if (p.status !== 'promised' || p.accepted_at) throw new CoreError(409, 'not_waiting', { status: p.status, accepted: Boolean(p.accepted_at) });
    const f = store.getFeature(p.feature_id);
    if (!f || !pledgesOpen(f, now)) throw new CoreError(409, 'not_accepting_pledges', { status: f?.status });
    if (!store.updatePledge(p.id, { status: ['promised'], accepted_at: null }, { accepted_at: iso(now) })) throw new CoreError(409, 'not_waiting');
    return store.getPledge(p.id)!;
  }

  /** The maintainer declines a company promise: released, never invoiced. */
  async function declineCompanyPledge(pledgeId: string, now = clock()) {
    const p = store.getPledge(pledgeId);
    if (!p || p.collect_by !== 'invoice' || p.pool_id) throw new CoreError(404, 'pledge_not_found');
    if (!(await release(p, 'declined_by_maintainer', now))) throw new CoreError(409, 'not_waiting', { status: store.getPledge(p.id)?.status });
    return store.getPledge(p.id)!;
  }

  /**
   * PROVIDER SAID: a payment method was saved. Active only if the request is still open AND on the
   * terms this pledger saw (same deadline, S9). Otherwise released at once, nothing charged.
   */
  async function onSetupSaved(e: { rail: string; pledgeId: string; checkoutRef: string | null; customerRef: string | null; setupRef: string | null; paymentMethodRef: string; email: string | null; now?: Date }) {
    if (e.pledgeId.startsWith(POOL_PREFIX)) return onPoolSetupSaved({ ...e, poolId: e.pledgeId.slice(POOL_PREFIX.length) });
    const now = e.now ?? clock();
    const p = store.getPledge(e.pledgeId);
    if (!p || p.rail !== e.rail) return 'ignored';
    if (p.checkout_ref && e.checkoutRef && p.checkout_ref !== e.checkoutRef) return 'ignored';
    // 'canceled' too: the sweep may have given up on a checkout the pledger did finish. Never
    // after a funder's own cancel or a re-pricing, though: those are final.
    const from: PledgeStatus[] = ['pending', 'canceled'];
    if (!from.includes(p.status) || p.last_error === 'funder_canceled' || p.last_error === 'terms_changed') {
      // A method saved for a pledge that's already over: let it go at the provider too.
      if ((p.status === 'canceled' || p.status === 'released') && p.payment_method_ref !== e.paymentMethodRef) {
        await rails.byName(p.rail)?.release({ paymentMethodRef: e.paymentMethodRef, customerRef: e.customerRef }).catch(() => {});
      }
      return 'ignored';
    }
    const f = store.getFeature(p.feature_id);
    const ids = { customer_ref: e.customerRef ?? p.customer_ref, setup_ref: e.setupRef, payment_method_ref: e.paymentMethodRef, email: e.email?.slice(0, 320) ?? null };
    const open = Boolean(f && pledgesOpen(f, now));
    if (open && f!.deadline_at === p.deadline_at) {
      const ok = store.updatePledge(p.id, { status: from }, { ...ids, status: 'active', activated_at: iso(now), closed_at: null, last_error: null });
      return ok ? 'activated' : 'ignored';
    }
    const why = open ? 'terms_changed_before_saved' : 'closed_before_saved';
    if (!store.updatePledge(p.id, { status: from }, { ...ids, status: 'released', closed_at: iso(now), last_error: why })) return 'ignored';
    await releaseMethod(p.id);
    return 'released';
  }

  /** PROVIDER SAID: the pledger abandoned checkout (it expired). */
  const onSetupAbandoned = (e: { rail: string; pledgeId: string; now?: Date }) =>
    e.pledgeId.startsWith(POOL_PREFIX)
      ? store.updatePool(e.pledgeId.slice(POOL_PREFIX.length), ['pending'], { status: 'canceled', closed_at: iso(e.now ?? clock()), last_error: 'checkout_abandoned' })
      : store.updatePledge(e.pledgeId, { status: ['pending'], rail: e.rail }, { status: 'canceled', closed_at: iso(e.now ?? clock()) });

  /** Rails with no "saved" webhook (PayPal): ask the provider, server to server. Repeatable. */
  async function confirmSetupWithProvider(pledgeId: string, now = clock()) {
    const p = store.getPledge(pledgeId);
    if (!p || (p.status !== 'pending' && p.status !== 'canceled') || !p.checkout_ref || p.last_error === 'funder_canceled' || p.last_error === 'terms_changed') return 'ignored';
    const rail = rails.byName(p.rail);
    if (!rail?.save.confirm) return 'ignored';
    const r = await rail.save.confirm({ pledgeId: p.id, checkoutRef: p.checkout_ref });
    return r === 'pending' || r === 'gone' ? r : onSetupSaved({ rail: p.rail, pledgeId: p.id, ...r, now });
  }

  /** RULE 1: the funder cancels their own pledge, before it is charged. */
  async function cancelPledge(pledgeId: string, token: string, now = clock()): Promise<'released' | 'canceled'> {
    const p = store.getPledge(pledgeId);
    // A sponsor's match is never cancelled through a pledge link (the sponsor withdraws its offer).
    if (!p || p.pool_id || !token || !sameToken(manageToken(p.id), token)) throw new CoreError(404, 'pledge_not_found');
    // A company may always withdraw its promise before the invoice is sent: its consent says so,
    // whatever the card rule (funderCancel) is.
    if (p.collect_by !== 'invoice' && termsOfPledge(p).funderCancel === 'never') throw new CoreError(403, 'cancel_not_allowed');
    if (p.status === 'pending' || p.status === 'canceled') {
      store.updatePledge(p.id, { status: ['pending', 'canceled'] }, { status: 'canceled', closed_at: iso(now), last_error: 'funder_canceled' });
      if (p.checkout_ref) await abandonSetup(p.rail, p.checkout_ref);
      return 'canceled';
    }
    if (p.status === 'released' || (RELEASABLE_STATUSES.includes(p.status) && (await release(p, 'funder_canceled', now)))) return 'released';
    // A company whose promise is stuck before any invoice was recorded, with no attempt running, may
    // still withdraw: its consent says "any time before the invoice is sent".
    if (p.collect_by === 'invoice' && p.status === 'invoicing' && !p.pay_link_ref && settled(p, now)) {
      try {
        if ((await releaseInvoicing(p, 'funder_canceled', now)) === 'released') return 'released';
      } catch {
        /* an attempt claimed it meanwhile: too late */
      }
    }
    throw new CoreError(409, 'too_late', { status: store.getPledge(p.id)?.status });
  }

  // ─── Shipping: the only path that charges anyone ───────────────────────────────────────────

  /**
   * Mark shipped (a public link is required). Charges wait for the project's undo window: the
   * request is "shipping" until then, and settleShip() charges every chargeable pledge once,
   * off-session. With no window, that happens now. Frozen terms decide a late ship (charges
   * nobody by default) and a goal not reached (a price signal by default; on an all-or-nothing item,
   * card pledges and accepted company promises must reach it together: towardGoal, shipOutcome).
   */
  async function shipFeature(id: string, shipUrl: string, now = clock()): Promise<ChargeSummary & { canceled: number; late: boolean; charge_after: string | null }> {
    const f = store.getFeature(id);
    if (!f) throw new CoreError(404, 'feature_not_found');
    const url = publicUrl(shipUrl, settings(f.project_id).maxShipUrl);
    // Endings are final (S5): an expired request's pledges are already released.
    if (f.status !== 'accepted') throw new CoreError(409, 'not_shippable', { status: f.status });
    // A match covers items shipped strictly after it was accepted, and times are kept to the second: a
    // ship in the very second a match on this item was accepted would never be matched. Refused, so the
    // maintainer ships a moment later and the backers keep their match.
    const stamp = iso(now);
    if (store.findPools({ status: ['active'] }).some((p) => p.accepted_at === stamp && (p.feature_id === id || (!p.feature_id && p.project_id === f.project_id)))) {
      throw new CoreError(409, 'match_just_accepted', { hint: 'A match on this item was accepted this very second. Nothing was changed: ship it again in a moment.' });
    }
    const late = Boolean(f.deadline_at) && Date.parse(f.deadline_at!) < now.getTime();
    const windowMs = Math.max(0, settings(f.project_id).shipUndoMs);
    const chargeAfter = iso(new Date(now.getTime() + windowMs));
    if (!store.updateFeature(id, ['accepted'], { status: windowMs ? 'shipping' : 'shipped', shipped_at: iso(now), ship_url: url, charge_after: chargeAfter })) {
      throw new CoreError(409, 'not_shippable');
    }
    const canceled = await cancelPending(id, now);
    const out = windowMs ? { submitted: 0, action_required: 0, errors: 0, released: 0 } : await settleShip(id, now);
    return { ...out, canceled, late, charge_after: windowMs ? chargeAfter : null };
  }

  /** Take back a ship while its undo window is open: nothing was charged; pledges stay as they were. */
  function undoShip(id: string, now = clock()) {
    const f = store.getFeature(id);
    if (!f) throw new CoreError(404, 'feature_not_found');
    if (f.status !== 'shipping' || !f.charge_after || Date.parse(f.charge_after) <= now.getTime()) {
      throw new CoreError(409, 'undo_window_closed', { status: f.status });
    }
    // Matches withdrawn after this ship still owed it one (P4). Taken back, the item is open again and
    // carries no match: its backers are told, as at the withdrawal for the items that were open then.
    const owedBy = store.findPools({ status: ['withdrawn'] }).filter((p) => (p.feature_id === id || (!p.feature_id && p.project_id === f.project_id)) && shippedInScope(p, f));
    if (!store.updateFeature(id, ['shipping'], { status: 'accepted', shipped_at: null, ship_url: null, charge_after: null })) {
      throw new CoreError(409, 'undo_window_closed');
    }
    // One notice per withdrawn match (each names its own sponsor). A withdrawal in the ship's own second
    // is not in scope here: its backers were told at the withdrawal, and are not told twice.
    for (const pool of owedBy) {
      for (const p of cardPledges(id, pool.livemode).filter((x) => x.status === 'active')) {
        void notifier.send(matchWithdrawnNotice(pool, f, p)).catch((err) => note(p.id, `notify_error: ${errText(err)}`));
      }
    }
    return store.getFeature(id)!;
  }

  /** The undo window has closed: shipped is final now, and the charges run. */
  async function settleShip(id: string, now = clock()): Promise<ChargeSummary> {
    const f = store.getFeature(id);
    if (f?.status === 'shipping' && f.charge_after && Date.parse(f.charge_after) <= now.getTime()) store.updateFeature(id, ['shipping'], { status: 'shipped' });
    const g = store.getFeature(id);
    if (g?.status !== 'shipped') return { submitted: 0, action_required: 0, errors: 0, released: 0 };
    return chargeActive(id, now);
  }

  /**
   * Whether a final ship charges its pledges or releases them all (an all-or-nothing goal not reached).
   * Decided once and kept on the item before any pledge is released or charged, because the pledges can't
   * answer it afterwards: each release or refund changes the sum. Whoever comes next (the sweep after a
   * restart, or one running beside a slow release) reads the answer and finishes it. It asks what was
   * pledged and promised, never what this server can charge now: pledges whose provider keys are missing
   * wait under `charge`, like those of any other item (chargeActive), and are charged when the keys return.
   */
  function shipOutcome(f: FundingState, now: Date): NonNullable<FundingState['ship_outcome']> {
    if (f.ship_outcome) return f.ship_outcome;
    const goal = goalOf(f);
    const pledges = store.findPledges({ featureId: f.id });
    const decide = () => {
      if (!goal) return 'charge';
      // Settled part-way by a version that didn't keep the outcome: what it did says what it had decided.
      if (pledges.some((p) => p.last_error?.startsWith('goal_not_reached'))) return 'release';
      if (pledges.some((p) => p.charge_attempted_at)) return 'charge';
      const counted = pledges.filter((p) => !overdueRelease(p, f));
      return towardGoal(counted, termsOf(f), f.shipped_at ?? iso(now)).total < goal.cents ? 'release' : 'charge';
    };
    const outcome = decide();
    store.updateFeature(f.id, ['shipped'], { ship_outcome: outcome });
    return outcome;
  }

  /**
   * Why this uncharged pledge should already be released, or null: its item was closed, or was extended
   * under terms that release everyone. Only a stop part-way through those releases leaves one behind.
   */
  function overdueRelease(p: Pledge, f: FundingState): string | null {
    if (f.status === 'declined' || f.status === 'expired') return f.status;
    if (!p.pool_id && f.terms?.deadlineExtension === 'release_all' && f.deadline_at && Date.parse(p.deadline_at) < Date.parse(f.deadline_at)) return 'deadline_extended';
    return null;
  }

  /** Is this pledge chargeable at this ship? (S2, S3, S4 and S6 in one place.) */
  function chargeable(p: Pledge, f: FundingState): { ok: true } | { ok: false; why: string } {
    if (f.status !== 'shipped' || !f.shipped_at) return { ok: false, why: 'not_shipped' };
    if (f.ship_outcome === 'release') return { ok: false, why: 'goal_not_reached' };
    const overdue = overdueRelease(p, f);
    if (overdue) return { ok: false, why: overdue };
    const rail = rails.byName(p.rail);
    if (!rail?.configured()) return { ok: false, why: 'rail_unavailable' };
    if (liveOf(rail) !== p.livemode) return { ok: false, why: 'mode_mismatch' };
    if (!termsOf(f).lateShipCharges && Date.parse(f.shipped_at) > Date.parse(p.deadline_at)) return { ok: false, why: 'shipped_after_pledge_deadline' };
    return { ok: true };
  }

  /**
   * Charge every active pledge on a shipped request, or release them all when it missed its
   * all-or-nothing goal (shipOutcome); after the lease, reconcile any charge that never got an
   * answer (the rail adopts a charge that went through rather than making another).
   */
  async function chargeActive(featureId: string, now = clock()): Promise<ChargeSummary> {
    const f = store.getFeature(featureId);
    if (!f) throw new CoreError(404, 'feature_not_found');
    if (f.status !== 'shipped') throw new CoreError(409, 'not_shipped', { status: f.status });
    f.ship_outcome = shipOutcome(f, now);
    const summary: ChargeSummary = { submitted: 0, action_required: 0, errors: 0, released: 0 };
    if (f.ship_outcome === 'release') summary.released = await releaseAll(featureId, 'goal_not_reached', now);
    const count = (r: string) => {
      if (r === 'skipped') return;
      if (r === 'invoiced') summary.invoiced = (summary.invoiced ?? 0) + 1;
      else summary[r === 'submitted' || r === 'collected' ? 'submitted' : r === 'action_required' ? 'action_required' : 'errors']++;
    };
    const leaseCutoff = now.getTime() - settings().chargeRetryAfterMs;
    const rows = store.findPledges({ featureId, status: ['active', 'charging', 'promised', 'invoicing'] }).sort((a, b) => a.created_at.localeCompare(b.created_at));
    for (const p of rows) {
      if (p.status === 'promised' || p.status === 'invoicing') {
        count(await invoicePromise(p, f, now, leaseCutoff, summary));
        continue;
      }
      if (p.status === 'active') {
        const can = chargeable(p, f);
        if (!can.ok && can.why === 'rail_unavailable') {
          note(p.id, 'rail_unavailable'); // not the pledger's fault: stays active (cancelable), retried later
          summary.errors++;
          continue;
        }
        if (!can.ok) {
          if (await release(p, can.why, now)) summary.released++;
          continue;
        }
        if (!store.updatePledge(p.id, { status: ['active'] }, { status: 'charging', charge_attempted_at: iso(now) })) continue;
      } else {
        // 'charging' and never heard back: after the lease, claim it again. One with a payment id
        // is only ever ASKED about, never charged again.
        if (!p.charge_attempted_at || Date.parse(p.charge_attempted_at) > leaseCutoff) continue;
        if (!store.updatePledge(p.id, { status: ['charging'], charge_attempted_at: p.charge_attempted_at }, { charge_attempted_at: iso(now) })) continue;
        if (p.payment_ref) {
          count(await reconcilePayment(p.id, now));
          continue;
        }
      }
      count(await attemptCharge(p.id, now, p.status === 'charging'));
    }
    return summary;
  }

  /**
   * One company promise on a shipped request: release it if the maintainer never accepted it or the
   * ship can't charge it (late, other mode); otherwise claim it (promised → invoicing) and send its
   * one invoice. Every claim carries a fresh `invoice_claim`; only the attempt holding the current
   * claim may write, so a release, correction or second claim can never race an attempt into a
   * second, untracked invoice. A claim that never got an answer is retried after the lease.
   */
  async function invoicePromise(p: Pledge, f: FundingState, now: Date, leaseCutoff: number, summary: ChargeSummary): Promise<string> {
    const claim = newId();
    if (p.status === 'promised') {
      if (!p.accepted_at) {
        if (await release(p, 'not_accepted_by_maintainer', now)) summary.released++;
        return 'skipped';
      }
      const can = chargeable(p, f);
      const rail = rails.byName(p.rail);
      if ((!can.ok && can.why === 'rail_unavailable') || (can.ok && !rail?.collect.invoice)) {
        note(p.id, 'rail_unavailable'); // stays promised (withdrawable), retried later
        return 'error';
      }
      if (!can.ok) {
        if (await release(p, can.why, now)) summary.released++;
        return 'skipped';
      }
      if (!store.updatePledge(p.id, { status: ['promised'], invoice_claim: p.invoice_claim ?? null }, { status: 'invoicing', charge_attempted_at: iso(now), invoice_claim: claim, invoice_first_claim_at: iso(now) })) return 'skipped';
    } else {
      // Stuck (failed at the provider too often): it waits for the maintainer, no more hourly retries.
      if ((p.invoice_attempts ?? 0) >= settings(f.project_id).invoiceMaxAttempts) return 'skipped';
      if (!p.charge_attempted_at || Date.parse(p.charge_attempted_at) > leaseCutoff) return 'skipped';
      if (!store.updatePledge(p.id, { status: ['invoicing'], invoice_claim: p.invoice_claim ?? null }, { charge_attempted_at: iso(now), invoice_claim: claim })) return 'skipped';
    }
    return attemptInvoice(p.id, now);
  }

  /**
   * Is a promise in `invoicing` free for the maintainer (or the company) to act on: no attempt can
   * still be running, because the attempt lease has passed since its last claim? (An attempt that
   * outlives its lease still checks its claim before every outside step: see attemptInvoice.)
   */
  const settled = (p: Pledge, now: Date) => {
    if (p.status !== 'invoicing') return false;
    if (!p.charge_attempted_at) return true;
    const s = settings(store.getFeature(p.feature_id)?.project_id);
    // At the attempt limit nothing will claim it again (only the maintainer's retry, which resets
    // the count), so a short wait is enough: past Stripe search's normal lag, so an invoice the last
    // attempt made without recording it can be found.
    const wait = (p.invoice_attempts ?? 0) >= s.invoiceMaxAttempts ? SEARCH_LAG_MS : s.chargeRetryAfterMs;
    return now.getTime() - Date.parse(p.charge_attempted_at) >= wait;
  };

  /**
   * Withdraw an invoice an attempt made after it lost its claim, unless the promise still has a use
   * for it: the record references it, or the promise is still being invoiced under another claim
   * with no invoice recorded yet (that attempt finds and adopts this one; a later release's search
   * withdraws it if nothing does).
   */
  async function withdrawOrphan(pledgeId: string, ref: string) {
    const q = store.getPledge(pledgeId);
    if (q && q.pay_link_ref === ref && ['invoicing', 'invoiced', 'unpaid', 'collected', 'disputed', 'refunded'].includes(q.status)) return; // it is the record's own
    if (q && q.status === 'invoicing' && !q.pay_link_ref) return; // the current claimant may adopt it
    try {
      const rail = q && rails.byName(q.rail);
      if (!rail?.configured() || liveOf(rail) !== q!.livemode || !rail.collect.withdrawPayLink) throw new Error('rail_unavailable_or_other_mode');
      await rail.collect.withdrawPayLink(ref);
    } catch (e) {
      note(pledgeId, `orphan invoice ${ref} not withdrawn here (${errText(e)}): void it in the provider's dashboard`);
    }
  }

  async function attemptInvoice(pledgeId: string, now: Date) {
    const p = store.getPledge(pledgeId);
    if (!p || p.status !== 'invoicing' || !p.invoice_claim) return 'error';
    const claim = p.invoice_claim;
    const mine = { status: ['invoicing'] as PledgeStatus[], invoice_claim: claim };
    const f = store.getFeature(p.feature_id);
    const can = f ? chargeable(p, f) : { ok: false as const, why: 'feature_missing' };
    const rail = rails.byName(p.rail);
    if (!can.ok || !rail?.collect.invoice) {
      store.updatePledge(p.id, mine, { last_error: `not_invoiced: ${can.ok ? 'rail_unavailable' : can.why}` });
      return 'error';
    }
    const billing = store.billingOf?.(p.id);
    if (!billing || billing.holdForConfirmation) {
      // No details, or a corrected billing email the company hasn't confirmed: no invoice goes there yet.
      store.updatePledge(p.id, mine, { last_error: billing ? 'waiting_for_email_confirmation' : 'not_invoiced: billing_details_missing' });
      return 'error';
    }
    const days = p.invoice_due_days ?? DEFAULT_INVOICE_DUE_DAYS;
    // When were its keys made? Unknown (an older row) or in the future (a clock moved back): treat
    // them as expired, so a lost invoice is searched for rather than assumed absent.
    const first = p.invoice_first_claim_at ? Date.parse(p.invoice_first_claim_at) : Number.NaN;
    const keysFresh = Number.isFinite(first) && first <= now.getTime() && now.getTime() - first < 23 * 3_600_000;
    // Each object is recorded the moment the provider made it, only while this attempt holds the claim.
    const remember = {
      customer: (ref: string) => store.updatePledge(p.id, mine, { customer_ref: ref }),
      invoice: (ref: string) => store.updatePledge(p.id, mine, { pay_link_ref: ref }),
      still: () => {
        const q = store.getPledge(p.id);
        return q?.status === 'invoicing' && q.invoice_claim === claim;
      },
    };
    let r: Awaited<ReturnType<NonNullable<typeof rail.collect.invoice>>>;
    try {
      r = await rail.collect.invoice({
        pledgeId: p.id,
        amountCents: p.amount_cents,
        customerRef: p.customer_ref,
        invoiceRef: p.pay_link_ref,
        billing,
        description: `Pledge toward "${termsOf(f!).title}", shipped: ${f!.ship_url ?? ''}`.slice(0, 500),
        daysUntilDue: days,
        // Its own first attempt, or keys from its first attempt still fresh (23h, inside Stripe's 24h).
        safeWithoutSearch: keysFresh,
        remember,
      });
    } catch (e) {
      if (e instanceof InvoiceAbandoned) {
        if (e.made) await withdrawOrphan(p.id, e.made);
        return 'skipped';
      }
      // Still ours: stays 'invoicing' with whatever it recorded, retried after the lease until the
      // limit; then it waits for the maintainer, flagged. (Not ours any more: nothing to write.)
      const n = (store.getPledge(p.id)?.invoice_attempts ?? 0) + 1;
      const max = settings(f!.project_id).invoiceMaxAttempts;
      store.updatePledge(p.id, mine, { invoice_attempts: n, last_error: `${n >= max ? 'invoice_stuck' : 'invoice_error'}: ${errText(e)}` });
      return 'error';
    }
    if (r.missing) {
      // The recorded invoice no longer exists (a draft deleted): forget it, so the next attempt makes
      // or adopts a live one instead of resuming a dead id.
      store.updatePledge(p.id, mine, { pay_link_ref: null, last_error: `invoice_error: recorded invoice ${r.ref} no longer exists` });
      return 'error';
    }
    if (r.voided) {
      // The recorded invoice was voided (its webhook lost or late): the promise ends unpaid.
      store.updatePledge(p.id, mine, { status: 'unpaid', closed_at: iso(now), last_error: 'invoice_voided' });
      return 'skipped';
    }
    if (r.paid) {
      // Resumed an invoice the company had already paid: collected now, not "invoiced".
      const q = store.getPledge(p.id)!;
      if (q.invoice_claim === claim) companyInvoicePaid(q, r.ref, r.paid.paymentRef || r.ref, now);
      return 'invoiced';
    }
    const warn = r.warnings?.length ? `warning: ${r.warnings.join(', ')}` : null;
    if (!store.updatePledge(p.id, mine, { status: 'invoiced', customer_ref: r.customerRef, pay_link_ref: r.ref, pay_link_url: r.url, pay_link_due_at: iso(addDays(now, days)), invoice_attempts: 0, last_error: warn })) {
      // The promise moved on while the provider answered (released, or already collected): an
      // invoice it no longer uses is withdrawn.
      await withdrawOrphan(p.id, r.ref);
      return 'skipped';
    }
    return 'invoiced';
  }

  /**
   * Release a promise in `invoicing` that no attempt is running on (the lease has passed): any
   * invoice it made is withdrawn (deleted while a draft, voided when open), the recorded one and any
   * an interrupted attempt made without recording it (found by search). A paid one is collected
   * instead. Whatever can't be done from here is noted, and the audit lists it.
   */
  async function releaseInvoicing(p: Pledge, why: string, now: Date): Promise<'released' | 'collected'> {
    const rail = rails.byName(p.rail);
    const here = Boolean(rail?.configured() && liveOf(rail!) === p.livemode);
    if (p.pay_link_ref && here) {
      const paid = await rail!.collect.payLinkStatus?.(p.pay_link_ref).catch(() => undefined);
      if (paid?.paid) {
        companyInvoicePaid(p, p.pay_link_ref, paid.paymentRef || p.pay_link_ref, now);
        return 'collected';
      }
    }
    // The compare-and-set holds the claim seen: if an attempt claimed it since, this release fails.
    if (!store.updatePledge(p.id, { status: ['invoicing'], invoice_claim: p.invoice_claim ?? null }, { status: 'released', closed_at: iso(now), last_error: why, invoice_claim: null })) {
      throw new CoreError(409, 'attempt_in_flight');
    }
    const problems: string[] = [];
    const refs = new Set<string>(p.pay_link_ref ? [p.pay_link_ref] : []);
    try {
      if (!here || !rail!.collect.findInvoices) throw new Error('rail_unavailable_or_other_mode');
      for (const inv of await rail!.collect.findInvoices(p.id)) if (inv.status === 'draft' || inv.status === 'open') refs.add(inv.ref);
    } catch (e) {
      problems.push(`could not check for an unrecorded invoice (${errText(e)}): check Stripe for invoices with metadata pledge_id ${p.id}`);
    }
    for (const ref of refs) {
      try {
        if (!here || !rail!.collect.withdrawPayLink) throw new Error('rail_unavailable_or_other_mode');
        await rail!.collect.withdrawPayLink(ref);
      } catch (e) {
        problems.push(`invoice ${ref} not withdrawn here (${errText(e)}): void it in the provider's dashboard`);
      }
    }
    if (problems.length) note(p.id, `${why}; ${problems.join('; ')}`);
    return 'released';
  }

  /**
   * THE MAINTAINER (passkey): release a promise the provider keeps refusing, or one stranded by a
   * key switch (test ↔ live), so it stops showing as promised. Only when no attempt is running.
   */
  async function releaseStuckPromise(pledgeId: string, now = clock()) {
    const p = store.getPledge(pledgeId);
    if (!p || p.collect_by !== 'invoice') throw new CoreError(404, 'pledge_not_found');
    const f = store.getFeature(p.feature_id);
    if (p.status === 'promised' && f?.status === 'shipped') {
      if (!(await release(p, 'released_by_maintainer', now))) throw new CoreError(409, 'not_stuck');
      return store.getPledge(p.id)!;
    }
    if (!settled(p, now)) throw new CoreError(409, p.status === 'invoicing' ? 'attempt_in_flight' : 'not_stuck', { status: p.status });
    await releaseInvoicing(p, 'released_by_maintainer', now);
    return store.getPledge(p.id)!;
  }

  /** THE MAINTAINER: try a stuck promise again now (only when no attempt is running). */
  async function retryStuckPromise(pledgeId: string, opts: { now?: Date } = {}) {
    const now = opts.now ?? clock();
    const p = store.getPledge(pledgeId);
    if (!p || p.collect_by !== 'invoice') throw new CoreError(404, 'pledge_not_found');
    if (!settled(p, now)) throw new CoreError(409, p.status === 'invoicing' ? 'attempt_in_flight' : 'not_stuck', { status: p.status });
    if (!store.updatePledge(p.id, { status: ['invoicing'], invoice_claim: p.invoice_claim ?? null }, { invoice_attempts: 0, charge_attempted_at: iso(now), invoice_claim: newId() })) {
      throw new CoreError(409, 'attempt_in_flight');
    }
    await attemptInvoice(p.id, now);
    return store.getPledge(p.id)!;
  }

  /**
   * THE MAINTAINER is about to correct a stuck promise's billing details (before any invoice was
   * recorded, with no attempt running). Any invoice an interrupted attempt made without recording
   * it is withdrawn, and the old customer dropped, so the next attempt (whoever starts it) makes a
   * fresh customer with the corrected details. Refused when search can't rule out such an invoice.
   */
  async function prepareCorrection(pledgeId: string, now = clock()) {
    const p = store.getPledge(pledgeId);
    if (!p || p.collect_by !== 'invoice') throw new CoreError(404, 'pledge_not_found');
    // A sponsor's invoiced match takes its details from the match offer, not a company form.
    if (p.pool_id) throw new CoreError(409, 'match_billing_not_correctable', { hint: "A match's billing details are the sponsor's offer: release or retry it instead." });
    if (!settled(p, now)) throw new CoreError(409, p.status === 'invoicing' ? 'attempt_in_flight' : 'not_stuck', { status: p.status });
    if (p.pay_link_ref) throw new CoreError(409, 'invoice_exists', { hint: 'An invoice was already made: release the promise instead.' });
    const rail = rails.byName(p.rail);
    if (!rail?.configured() || liveOf(rail) !== p.livemode || !rail.collect.findInvoices || !rail.collect.withdrawPayLink) throw new CoreError(503, 'rail_unavailable');
    let found: { ref: string; status: string }[];
    try {
      found = await rail.collect.findInvoices(p.id);
    } catch {
      throw new CoreError(503, 'cannot_check_for_invoices', { hint: 'Stripe search is unavailable; try again later.' });
    }
    if (found.some((i) => i.status === 'paid')) throw new CoreError(409, 'invoice_paid', { hint: 'An unrecorded invoice was paid: retry instead, to collect it.' });
    for (const inv of found) if (inv.status === 'draft' || inv.status === 'open') await rail.collect.withdrawPayLink(inv.ref);
    // New claim: an attempt that somehow still runs can no longer write; the customer starts fresh.
    if (!store.updatePledge(p.id, { status: ['invoicing'], invoice_claim: p.invoice_claim ?? null }, { customer_ref: null, invoice_attempts: 0, invoice_claim: newId() })) throw new CoreError(409, 'attempt_in_flight');
    return store.getPledge(p.id)!;
  }

  /** Ask the provider what happened to a payment we already have an id for. Never charges. */
  async function reconcilePayment(pledgeId: string, now: Date) {
    const p = store.getPledge(pledgeId);
    if (!p || p.status !== 'charging' || !p.payment_ref) return 'waiting';
    const rail = rails.byName(p.rail);
    const st = rail?.configured() && rail.collect.status ? await rail.collect.status(p.payment_ref).catch(() => 'unknown' as const) : 'unknown';
    if (st === 'succeeded' || st === 'refunded' || st === 'partially_refunded') {
      await onChargeSucceeded({ rail: p.rail, pledgeId: p.id, paymentRef: p.payment_ref, now });
      if (st === 'refunded') onPaymentReversed({ rail: p.rail, paymentRef: p.payment_ref, kind: 'refunded', now });
      return 'collected';
    }
    if (st === 'failed') {
      await requirePayment(p.id, 'payment_failed', now);
      return 'action_required';
    }
    note(p.id, `awaiting_provider: payment ${st}`);
    return 'waiting';
  }

  async function attemptCharge(pledgeId: string, now: Date, reconcile: boolean) {
    const p = store.getPledge(pledgeId);
    if (!p || p.status !== 'charging' || !p.payment_method_ref) return 'error';
    const f = store.getFeature(p.feature_id);
    // Re-check at the moment of the provider call: a retry can come long after keys or modes changed.
    const can = f ? chargeable(p, f) : { ok: false as const, why: 'feature_missing' };
    const rail = rails.byName(p.rail);
    if (!can.ok || !rail) {
      note(p.id, `not_charged: ${can.ok ? 'rail_unavailable' : can.why}`);
      return 'error';
    }
    try {
      const r = await rail.collect.charge({
        pledgeId: p.id,
        amountCents: p.amount_cents,
        customerRef: p.customer_ref,
        paymentMethodRef: p.payment_method_ref,
        email: p.email,
        description: `Pledge: ${f!.title} (shipped)`.slice(0, 200),
      });
      if (!r.ok) {
        if (r.paymentRef) store.updatePledge(p.id, {}, { payment_ref: r.paymentRef });
        await requirePayment(p.id, r.code, now);
        return 'action_required';
      }
      store.updatePledge(p.id, { status: ['charging'] }, { payment_ref: r.paymentRef, last_error: null });
      // Normally the provider's webhook marks it collected. When reconciling (it never came), the
      // provider's own answer that the money moved is the confirmation.
      if (reconcile && r.settled) await onChargeSucceeded({ rail: p.rail, pledgeId: p.id, paymentRef: r.paymentRef, now });
      return 'submitted';
    } catch (e) {
      note(p.id, `charge_error: ${errText(e)}`); // stays 'charging' with no payment_ref: retried after the lease
      return 'error';
    }
  }

  /** A charge failed or needs the pledger: action_required, and one pay link. */
  async function requirePayment(pledgeId: string, code: string, now: Date) {
    const p = store.getPledge(pledgeId);
    // A match's pay-link window is its pool's (what the sponsor agreed to), not the item's.
    const days = p?.pool_id ? (store.getPool(p.pool_id)?.pay_link_days ?? termsOfPledge(p).payLinkDays) : p ? termsOfPledge(p).payLinkDays : settings().payLinkDays;
    const due = iso(addDays(now, days));
    store.updatePledge(pledgeId, { status: ['charging'] }, { status: 'action_required', last_error: code.slice(0, 200), pay_link_due_at: due });
    await ensurePayLink(pledgeId, now);
  }

  /** Create the pay link if this action_required pledge has none (or a stale claim). Repeatable. */
  async function ensurePayLink(pledgeId: string, now = clock()): Promise<Pledge | undefined> {
    const p0 = store.getPledge(pledgeId);
    if (!p0 || p0.status !== 'action_required') return p0;
    const current = p0.pay_link_ref;
    const stale = current?.startsWith(CREATING) && now.getTime() - Date.parse(current.slice(CREATING.length)) > settings().payLinkClaimStaleMs;
    if (current && !stale) return p0; // a link exists, or someone is making it right now
    // Claim it, so two concurrent callers (the charge response and its webhook) make one link.
    const claim = `${CREATING}${iso(now)}`;
    if (!store.updatePledge(pledgeId, { status: ['action_required'], pay_link_ref: current ?? null }, { pay_link_ref: claim })) return store.getPledge(pledgeId);
    const rail = rails.byName(p0.rail);
    const title = store.getFeature(p0.feature_id)?.title ?? 'a feature';
    try {
      if (!rail?.configured() || !rail.collect.payLink) throw new Error('rail_has_no_pay_link');
      const description = `Your pledge to "${title}": it shipped. The automatic charge didn't go through.`.slice(0, 350);
      const days = Math.max(1, Math.ceil(((p0.pay_link_due_at ? Date.parse(p0.pay_link_due_at) : now.getTime() + 7 * 86_400_000) - now.getTime()) / 86_400_000));
      const link = await rail.collect.payLink({ pledgeId: p0.id, amountCents: p0.amount_cents, customerRef: p0.customer_ref, email: p0.email, description, daysUntilDue: days });
      store.updatePledge(p0.id, { pay_link_ref: claim }, { pay_link_ref: link.ref, pay_link_url: link.url });
    } catch (e) {
      store.updatePledge(p0.id, { pay_link_ref: claim }, { pay_link_ref: null, last_error: `pay_link_error: ${errText(e)}` });
    }
    return store.getPledge(pledgeId);
  }

  const withdrawPayLink = async (rail: string, ref: string) => rails.byName(rail)?.collect.withdrawPayLink?.(ref);

  /** PROVIDER SAID: the off-session charge succeeded. */
  async function onChargeSucceeded(e: { rail: string; pledgeId: string; paymentRef: string; now?: Date }) {
    const before = store.getPledge(e.pledgeId);
    const patch = { status: 'collected' as const, payment_ref: e.paymentRef, collected_at: iso(e.now ?? clock()), last_error: null };
    if (!store.updatePledge(e.pledgeId, { status: ['charging', 'action_required'], rail: e.rail }, patch)) {
      if (before?.rail === e.rail && ['collected', 'disputed', 'refunded'].includes(before.status) && before.payment_ref !== e.paymentRef) {
        note(e.pledgeId, `paid_twice: ${e.paymentRef} (refund it)`);
      }
      // Lapsed or let go before the provider reported the charge: money that arrives is never silent.
      if (before?.rail === e.rail && ['unpaid', 'released', 'canceled'].includes(before.status)) note(e.pledgeId, `paid_after_release: ${e.paymentRef} (refund it)`);
      return false;
    }
    // It went through after all: withdraw the pay link so nobody pays twice.
    if (before?.pay_link_ref && !before.pay_link_ref.startsWith(CREATING)) {
      await withdrawPayLink(e.rail, before.pay_link_ref).catch((err) => note(e.pledgeId, `void_error: ${errText(err)}`));
    }
    await releaseMethod(e.pledgeId); // charged once, as agreed: the saved method is no longer needed
    // A match's card belongs to its pool: once a closed pool's last match settles, let it go now.
    if (before?.pool_id) await releasePoolMethods(e.now ?? clock());
    return true;
  }

  /** PROVIDER SAID: the off-session charge failed (also reported synchronously; first one wins). */
  async function onChargeFailed(e: { rail: string; pledgeId: string; paymentRef: string | null; code: string; now?: Date }) {
    const p = store.getPledge(e.pledgeId);
    if (!p || p.rail !== e.rail || p.status !== 'charging') return false;
    if (e.paymentRef) store.updatePledge(p.id, {}, { payment_ref: e.paymentRef });
    await requirePayment(p.id, e.code, e.now ?? clock());
    return true;
  }

  /**
   * PROVIDER SAID: the pay link (or a company's invoice) was paid. Accepted after the window too:
   * the money did arrive. A company invoice may be paid before our own "sent" record lands
   * (invoicing), or after it showed as unpaid: both are collected.
   */
  async function onPayLinkPaid(e: { rail: string; pledgeId: string; payLinkRef: string; paymentRef?: string | null; now?: Date }) {
    const p = store.getPledge(e.pledgeId);
    if (!p || p.rail !== e.rail) return false;
    const ref = e.paymentRef || e.payLinkRef;
    const patch = { status: 'collected' as const, payment_ref: ref, pay_link_ref: e.payLinkRef, collected_at: iso(e.now ?? clock()), closed_at: null, last_error: null };
    if (p.collect_by === 'invoice') return companyInvoicePaid(p, e.payLinkRef, ref, e.now ?? clock());
    if (store.updatePledge(e.pledgeId, { status: ['action_required', 'unpaid'], rail: e.rail }, patch)) {
      await releaseMethod(e.pledgeId);
      return true;
    }
    if (p.status === 'collected' && ref !== p.payment_ref) note(p.id, `paid_twice: ${ref} (refund it)`);
    return false;
  }

  /**
   * A company paid an invoice for this promise. Money that arrives is never silent: a different
   * invoice than the one recorded, a second payment, or a payment after the promise was released
   * is collected or noted for the maintainer (the audit lists it, the Money page shows it).
   */
  function companyInvoicePaid(p: Pledge, invoiceRef: string, paymentRef: string, now: Date) {
    const other = Boolean(p.pay_link_ref) && p.pay_link_ref !== invoiceRef;
    if (['invoicing', 'invoiced', 'unpaid'].includes(p.status)) {
      const why = other ? `paid_different_invoice: ${invoiceRef} was paid; ${p.pay_link_ref} was the one recorded (void it, and check for a second payment)` : null;
      return store.updatePledge(p.id, { status: ['invoicing', 'invoiced', 'unpaid'], rail: p.rail }, { status: 'collected', payment_ref: paymentRef, pay_link_ref: invoiceRef, collected_at: iso(now), closed_at: null, last_error: why });
    }
    if (['collected', 'disputed', 'refunded'].includes(p.status) && paymentRef !== p.payment_ref) note(p.id, `paid_twice: ${paymentRef} for invoice ${invoiceRef} (refund it)`);
    else if (p.status === 'released' || p.status === 'canceled') note(p.id, `paid_after_release: ${paymentRef} for invoice ${invoiceRef} (refund it)`);
    return false;
  }

  /**
   * PROVIDER SAID: a company's invoice was voided (by the maintainer, in their provider dashboard).
   * It can no longer be paid, so the promise ends unpaid.
   */
  function onInvoiceVoided(e: { rail: string; pledgeId: string; invoiceRef: string; now?: Date }) {
    const p = store.getPledge(e.pledgeId);
    if (!p || p.collect_by !== 'invoice' || p.rail !== e.rail) return false;
    // Ours: the one recorded, or (while still being made) one not yet recorded. Voiding it ends the
    // promise unpaid; an attempt still in flight then finds it no longer 'invoicing'.
    if (p.pay_link_ref ? p.pay_link_ref !== e.invoiceRef : p.status !== 'invoicing') return false;
    return store.updatePledge(e.pledgeId, { status: ['invoicing', 'invoiced', 'unpaid'] }, { status: 'unpaid', pay_link_ref: e.invoiceRef, closed_at: iso(e.now ?? clock()), last_error: 'invoice_voided' });
  }

  /** PROVIDER SAID: a collected payment was disputed, refunded, or a dispute was won. */
  function onPaymentReversed(e: { rail: string; paymentRef: string; kind: 'disputed' | 'refunded' | 'dispute_won'; now?: Date }) {
    const from: PledgeStatus[] = e.kind === 'dispute_won' ? ['disputed'] : ['collected', 'disputed'];
    const to: PledgeStatus = e.kind === 'dispute_won' ? 'collected' : e.kind;
    let changed = false;
    const now = e.now ?? clock();
    for (const p of store.findPledges({ rail: e.rail, paymentRef: e.paymentRef, status: from })) {
      changed = store.updatePledge(p.id, { status: from }, { status: to, closed_at: to === 'collected' ? null : iso(now) }) || changed;
    }
    return changed;
  }

  /**
   * PROVIDER SAID: part of a collected payment was refunded. The charge happened, so the pledge
   * stays collected; the refund is marked so the audit can show the net (security L9).
   * `refundedCents` is the total refunded so far, or null when the provider didn't say (an amount
   * already marked is then kept).
   */
  function onPartialRefund(e: { rail: string; paymentRef: string; refundedCents: number | null }) {
    const rows = store.findPledges({ rail: e.rail, paymentRef: e.paymentRef, status: ['collected'] });
    for (const p of rows) {
      if (e.refundedCents !== null) note(p.id, `partially_refunded: ${Math.max(0, Math.round(e.refundedCents))}`);
      else if (!p.last_error?.startsWith('partially_refunded')) note(p.id, 'partially_refunded: an amount the provider did not say');
    }
    return rows.length > 0;
  }

  // ─── Declining and lapsing: every pledge released, uncharged ───────────────────────────────

  async function closeFeature(id: string, kind: 'declined' | 'expired', reason: string | null, now = clock()) {
    const from = kind === 'declined' ? ['roadmap', 'accepted'] : ['accepted'];
    const f = store.getFeature(id);
    if (!f) throw new CoreError(404, 'feature_not_found');
    if (!from.includes(f.status)) throw new CoreError(409, 'cannot_close', { status: f.status });
    if (reason && reason.length > settings().maxCloseReason) throw new CoreError(400, 'reason_too_long');
    if (!store.updateFeature(id, from, { status: kind, closed_at: iso(now), close_reason: reason })) throw new CoreError(409, 'cannot_close');
    const canceled = await cancelPending(id, now);
    return { released: await releaseAll(id, kind, now), canceled };
  }

  // ─── Merging a duplicate: never once it is priced ──────────────────────────────────────────

  /**
   * Mark a request merged into another. Only before it is priced: a priced request may hold
   * pledges, so the maintainer declines it instead (which releases them). Compare-and-set on the
   * status, so it can't race an accept. Moving its votes is the board's job.
   */
  function mergeFeature(id: string, now = clock()) {
    const f = store.getFeature(id);
    if (!f) throw new CoreError(404, 'feature_not_found');
    const from = ['staged', 'roadmap'];
    if (f.status === 'merged') throw new CoreError(409, 'already_merged');
    if (!from.includes(f.status) || store.findPledges({ featureId: id, status: ['pending', 'promised', ...PLEDGED_STATUSES] }).length) {
      throw new CoreError(409, 'priced_decline_instead', { status: f.status });
    }
    if (!store.updateFeature(id, from, { status: 'merged', closed_at: iso(now) })) throw new CoreError(409, 'priced_decline_instead');
  }

  // ─── Matching pools ("a match"): a sponsor matches small pledges, charged only on collection ──

  const POOL_PREFIX = 'pool:';
  const poolOrThrow = (id: string) => {
    const pool = store.getPool(id);
    if (!pool) throw new CoreError(404, 'pool_not_found');
    return pool;
  };
  /** The items a pool covers: its one item, or every request of its project. */
  const poolFeatures = (pool: MatchPool) => (pool.feature_id ? [store.getFeature(pool.feature_id)].filter((f): f is FundingState => Boolean(f)) : store.findFeatures({ projectId: pool.project_id }));
  const poolManageToken = (poolId: string) => manageToken(`${POOL_PREFIX}${poolId}`);
  /** Pledges a match may count: saved cards (never a company's promise, never another match). */
  const cardPledges = (featureId: string, livemode: number) => store.findPledges({ featureId }).filter((p) => p.collect_by === 'card' && !p.pool_id && p.livemode === livemode);
  const matchOn = (pool: MatchPool, featureId: string) => store.findPledges({ featureId, poolId: pool.id })[0];

  /**
   * A sponsor offers a match. Card: a provider page saves a card (nothing is charged), and the
   * offer waits there as `pending` until the provider says it was saved. Invoice: the offer is made
   * at once (`offered`); the caller keeps the billing details. Either way it shows nowhere and
   * matches nothing until the maintainer accepts it (passkey). Its terms are fixed here.
   */
  async function startPool(input: {
    projectId: string;
    featureId: string | null;
    capCents: number;
    ratioPct: number;
    perPledgeCapCents: number;
    days: number;
    collectBy: 'card' | 'invoice';
    email?: string | null;
    scopeLabel: string;
    successUrl?: (p: { id: string; manageToken: string }) => string;
    cancelUrl?: (p: { id: string; manageToken: string }) => string;
    now?: Date;
  }): Promise<{ poolId: string; manageToken: string; url: string | null }> {
    const now = input.now ?? clock();
    const s = settings(input.projectId);
    if (!pledgesAllowed(s.fundingMode)) throw new CoreError(409, 'pledges_off_in_this_funding_mode', { mode: s.fundingMode });
    if (!s.matching) throw new CoreError(409, 'matching_off');
    const int = (v: unknown, min: number, max: number, code: string) => {
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw new CoreError(400, code, { min, max });
      return v;
    };
    const cap = int(input.capCents, s.poolMinCents, s.poolMaxCents, 'cap_out_of_range');
    const ratio = int(input.ratioPct, 25, 300, 'ratio_out_of_range');
    const perCap = int(input.perPledgeCapCents, Math.max(MIN_MATCH_CENTS, s.pledgeMinCents), s.pledgeMaxCents, 'per_pledge_cap_out_of_range');
    const days = int(input.days, 1, s.maxDeadlineDays, 'days_out_of_range');
    // The end of the stated UTC day, so "by the end of 12 December (UTC)" is exactly the cutoff.
    // For one item, never past its own deadline's day (no pledge can start after its deadline anyway).
    let endsAt = endOfUtcDay(addDays(now, days));
    if (input.featureId) {
      const f = store.getFeature(input.featureId);
      if (!f || f.hidden || f.project_id !== input.projectId) throw new CoreError(404, 'feature_not_found');
      if (!pledgesOpen(f, now)) throw new CoreError(409, 'not_accepting_pledges', { status: f.status });
      const last = endOfUtcDay(new Date(f.deadline_at!));
      if (endsAt > last) endsAt = last;
    }
    // Card offers are Stripe-only for now (one saved card charged once per item), as are invoices.
    const rail = rails.pick('stripe');
    if (!rail || (input.collectBy === 'invoice' && !rail.collect.invoice)) throw new CoreError(503, 'matching_not_available');
    const email = input.collectBy === 'invoice' ? String(input.email ?? '').trim() : null;
    if (input.collectBy === 'invoice' && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email!) || email!.length > 320)) throw new CoreError(400, 'email_required');
    const consent = matchConsent({ merchant: s.merchant, scope: input.scopeLabel, capCents: cap, ratioPct: ratio, perPledgeCapCents: perCap, endsAt, collectBy: input.collectBy, email, dueDays: s.invoiceDueDays, payLinkDays: s.payLinkDays });
    // The card's consent is shown whole at the provider or not at all: never cut short.
    if (input.collectBy === 'card' && consent.length > CARD_CONSENT_MAX) throw new CoreError(400, 'consent_too_long', { hint: 'These terms are too long to show in full at the card page. Use a shorter merchant name.' });
    const pool: MatchPool = {
      id: newId(),
      project_id: input.projectId,
      feature_id: input.featureId,
      status: input.collectBy === 'invoice' ? 'offered' : 'pending',
      collect_by: input.collectBy,
      cap_cents: cap,
      ratio_pct: ratio,
      per_pledge_cap_cents: perCap,
      ends_at: endsAt,
      currency: 'usd',
      rail: rail.name,
      livemode: liveOf(rail),
      ...{ checkout_ref: null, customer_ref: null, setup_ref: null, payment_method_ref: null },
      email,
      consent_text: consent,
      invoice_due_days: input.collectBy === 'invoice' ? s.invoiceDueDays : null,
      invoice_grace_days: input.collectBy === 'invoice' ? s.invoiceGraceDays : null,
      pay_link_days: input.collectBy === 'card' ? s.payLinkDays : null,
      ...{ accepted_at: null, activated_at: input.collectBy === 'invoice' ? iso(now) : null, closed_at: null, method_released_at: null, last_error: null },
      created_at: iso(now),
    };
    store.insertPool(pool);
    const token = poolManageToken(pool.id);
    if (input.collectBy === 'invoice') return { poolId: pool.id, manageToken: token, url: null };
    try {
      const links = { id: pool.id, manageToken: token };
      const r = await rail.save.start({
        pledgeId: `${POOL_PREFIX}${pool.id}`,
        amountCents: cap,
        featureTitle: `a match (${input.scopeLabel})`.slice(0, 120),
        consentText: consent,
        successUrl: input.successUrl?.(links) ?? '',
        cancelUrl: input.cancelUrl?.(links) ?? '',
        cardOnly: true,
      });
      store.updatePool(pool.id, ['pending'], { checkout_ref: r.checkoutRef, customer_ref: r.customerRef ?? null });
      return { poolId: pool.id, manageToken: token, url: r.url };
    } catch (e) {
      store.updatePool(pool.id, ['pending'], { status: 'canceled', closed_at: iso(now), last_error: `start_failed: ${errText(e)}` });
      throw new CoreError(502, 'provider_error');
    }
  }

  /** PROVIDER SAID: the sponsor's card was saved. Offered (for the maintainer), or let go if the offer is over. */
  async function onPoolSetupSaved(e: { rail: string; poolId: string; checkoutRef: string | null; customerRef: string | null; setupRef: string | null; paymentMethodRef: string; email: string | null; now?: Date }) {
    const now = e.now ?? clock();
    const pool = store.getPool(e.poolId);
    if (!pool || pool.rail !== e.rail || pool.collect_by !== 'card') return 'ignored';
    if (pool.checkout_ref && e.checkoutRef && pool.checkout_ref !== e.checkoutRef) return 'ignored';
    const ids = { customer_ref: e.customerRef ?? pool.customer_ref, setup_ref: e.setupRef, payment_method_ref: e.paymentMethodRef, email: e.email?.slice(0, 320) ?? null };
    const open = Date.parse(pool.ends_at) > now.getTime();
    // 'canceled' only by the abandoned-checkout sweep (never the sponsor's own withdrawal): the card did save.
    if (open && store.updatePool(pool.id, ['pending'], { ...ids, status: 'offered', activated_at: iso(now) })) return 'activated';
    if (open && pool.status === 'canceled' && pool.last_error === 'checkout_abandoned' && store.updatePool(pool.id, ['canceled'], { ...ids, status: 'offered', activated_at: iso(now), closed_at: null, last_error: null })) return 'activated';
    // A card saved for an offer that's over: let it go at the provider.
    if (pool.payment_method_ref !== e.paymentMethodRef) {
      await rails.byName(pool.rail)?.release({ paymentMethodRef: e.paymentMethodRef, customerRef: e.customerRef }).catch(() => {});
    }
    return 'ignored';
  }

  /** THE MAINTAINER (passkey) accepts a match offer: it shows on the board and matches from now on. */
  function acceptPool(poolId: string, now = clock()) {
    const pool = poolOrThrow(poolId);
    if (pool.status !== 'offered') throw new CoreError(409, 'not_waiting', { status: pool.status });
    if (Date.parse(pool.ends_at) <= now.getTime()) throw new CoreError(409, 'offer_ended');
    if (pool.feature_id) {
      const f = store.getFeature(pool.feature_id);
      if (!f || !pledgesOpen(f, now)) throw new CoreError(409, 'not_accepting_pledges', { status: f?.status });
    }
    if (!store.updatePool(pool.id, ['offered'], { status: 'active', accepted_at: iso(now) })) throw new CoreError(409, 'not_waiting');
    return store.getPool(pool.id)!;
  }

  /** THE MAINTAINER declines an offer (or the sponsor withdraws one) before it was ever accepted. */
  async function declinePool(poolId: string, now = clock()) {
    const pool = poolOrThrow(poolId);
    if (!store.updatePool(pool.id, ['pending', 'offered'], { status: 'declined', closed_at: iso(now) })) throw new CoreError(409, 'not_waiting', { status: pool.status });
    if (pool.checkout_ref && pool.status === 'pending') await abandonSetup(pool.rail, pool.checkout_ref);
    await releasePoolMethods(now);
    return store.getPool(pool.id)!;
  }

  /**
   * The sponsor withdraws (its manage link), or the maintainer stops it: no item that ships from now
   * on is matched. Matches already made stand, and an item that shipped before now (after the offer
   * was accepted) is still owed its match, worked out and charged by the sweep under the usual rules
   * (P4, the owner's rule). If it was live, funders on the items still open are told (their pledge is
   * unchanged; they may cancel). The card is let go once nothing more can be charged on it.
   */
  async function withdrawPool(poolId: string, by: { token: string } | { maintainer: true }, now = clock()) {
    const pool = store.getPool(poolId);
    if (!pool || ('token' in by && (!by.token || !sameToken(poolManageToken(pool.id), by.token)))) throw new CoreError(404, 'pool_not_found');
    const why = 'token' in by ? 'withdrawn_by_sponsor' : 'stopped_by_maintainer';
    if (!store.updatePool(pool.id, ['pending', 'offered', 'active'], { status: 'withdrawn', closed_at: iso(now), last_error: why })) {
      if (pool.status === 'withdrawn') return store.getPool(pool.id)!;
      throw new CoreError(409, 'too_late', { status: pool.status });
    }
    if (pool.checkout_ref && pool.status === 'pending') await abandonSetup(pool.rail, pool.checkout_ref);
    if (pool.status === 'active') {
      const closedAt = iso(now);
      for (const f of poolFeatures(pool)) {
        // Told: backers on items still open, and on an item that shipped in this very second (the strict
        // edge owes it nothing, but the match was on the board when it shipped). An item shipped earlier
        // is still owed its match: nothing to tell (unless that ship is later taken back: undoShip).
        const sameSecondShip = (f.status === 'shipping' || f.status === 'shipped') && f.shipped_at === closedAt && Boolean(pool.accepted_at && f.shipped_at > pool.accepted_at);
        if (f.status !== 'accepted' && !sameSecondShip) continue;
        for (const p of cardPledges(f.id, pool.livemode).filter((x) => x.status === 'active')) {
          await notifier.send(matchWithdrawnNotice(pool, f, p)).catch((err) => note(p.id, `notify_error: ${errText(err)}`));
        }
      }
    }
    await releasePoolMethods(now);
    return store.getPool(pool.id)!;
  }
  let matchNoticeUrl: (p: Pledge) => string = () => '';
  /** The notice that one match no longer applies to a backer's pledge, with the live matches that still do. */
  const matchWithdrawnNotice = (pool: MatchPool, f: FundingState, p: Pledge): PledgeNotice => ({
    kind: 'match_withdrawn',
    pledgeId: p.id,
    email: p.email,
    featureTitle: f.title,
    amountCents: p.amount_cents,
    manageUrl: matchNoticeUrl(p),
    poolId: pool.id,
    otherPoolIds: store
      .findPools({ status: ['active'] })
      .filter((o) => o.id !== pool.id && o.livemode === p.livemode && (o.feature_id === f.id || (!o.feature_id && o.project_id === f.project_id)) && startedInTime(p, o.ends_at))
      .map((o) => o.id),
  });
  /** The server tells the engine how to link a funder to their own pledge page (for match notices). */
  const setManageUrl = (fn: (p: Pledge) => string) => void (matchNoticeUrl = fn);

  /** Too late for this pledge: shipped after the deadline its funder agreed to (unless the item's terms charge late ships). */
  const shippedLate = (p: Pledge, f: FundingState) => !termsOf(f).lateShipCharges && Date.parse(f.shipped_at!) > Date.parse(p.deadline_at);
  /** Still active on a shipped item only because its rail is switched off here: it can't be charged, nor released as anyone's fault. */
  const stranded = (p: Pledge, f: FundingState) => {
    if (p.status !== 'active') return false;
    const can = chargeable(p, f);
    return !can.ok && can.why === 'rail_unavailable';
  };

  /**
   * Where one pool's match on one item stands. Null: nothing to work out (not shipped in scope, still
   * inside the undo window, matched already, or the card was let go). `settling`: a charge still to make
   * or to hear back about, or a pay link still open: always waited for. `stranded`: pledges that only a
   * switched-off rail keeps active, which would be waited for for good.
   */
  function matchState(pool: MatchPool, f: FundingState, now: Date) {
    if (!pool.accepted_at || !['active', 'withdrawn'].includes(pool.status)) return null; // withdrawn before it was ever accepted: it never owed anything
    // A card that was let go is never charged again: no match is made on it (the release path keeps
    // the card while one is owed, so this is a backstop, never the rule).
    if (pool.collect_by === 'card' && pool.method_released_at) return null;
    // Only items shipped strictly after the offer was accepted ("items that ship after the maintainer
    // accepts"), and, once withdrawn, strictly before the withdrawal ("shipped before you withdraw").
    if (f.status !== 'shipped' || !f.shipped_at || !shippedInScope(pool, f)) return null;
    if (Date.parse(f.charge_after ?? f.shipped_at) > now.getTime()) return null; // inside the undo window
    if (matchOn(pool, f.id)) return null;
    const pledges = cardPledges(f.id, pool.livemode);
    const cutoff = Date.parse(f.shipped_at) + (termsOf(f).payLinkDays + 1) * 86_400_000;
    const held = pledges.filter((p) => stranded(p, f));
    // Not final yet: a charge still to make or to hear back about (always waited for: the sweep and
    // its lease resolve them), or a pay link still open (waited for until its window has passed).
    const settling = pledges.some((p) => (p.status === 'active' && !held.includes(p)) || p.status === 'charging') || (pledges.some((p) => p.status === 'action_required') && now.getTime() < cutoff);
    const used = store.findPledges({ poolId: pool.id }).filter((p) => p.status !== 'released' && p.status !== 'canceled').reduce((a, p) => a + p.amount_cents, 0);
    /** The match on what was collected, plus `also` as if it had been. */
    const work = (also: Pledge[] = []) => {
      const eligible = [...pledges.filter((p) => p.status === 'collected' && p.payment_ref), ...also]
        // Started (checkout opened) by the end date, saved within the grace, and collected; in the order started.
        .filter((p) => startedInTime(p, pool.ends_at))
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
      return { eligible, ...computeMatch(pool, pool.cap_cents - used, eligible) };
    };
    return { settling, stranded: held, work };
  }

  /** Record a pool's one match on an item (to be charged, or released when too small). The match made, or null if one exists. */
  function recordMatch(pool: MatchPool, f: FundingState, m: ReturnType<NonNullable<ReturnType<typeof matchState>>['work']>, now: Date) {
    const id = newId();
    const charge = m.total >= MIN_MATCH_CENTS;
    const deadline = m.eligible.reduce((d, p) => (p.deadline_at > d ? p.deadline_at : d), f.shipped_at!);
    const row: Pledge & { pool_id: string } = {
      id,
      feature_id: f.id,
      amount_cents: m.total,
      currency: 'usd',
      status: !charge ? 'released' : pool.collect_by === 'invoice' ? 'promised' : 'active',
      rail: pool.rail,
      livemode: pool.livemode,
      collect_by: pool.collect_by,
      accepted_at: pool.collect_by === 'invoice' ? pool.accepted_at : null,
      invoice_due_days: pool.invoice_due_days,
      invoice_grace_days: pool.invoice_grace_days,
      pool_id: pool.id,
      checkout_ref: pool.checkout_ref,
      customer_ref: pool.customer_ref,
      setup_ref: pool.setup_ref,
      payment_method_ref: pool.collect_by === 'card' ? pool.payment_method_ref : null,
      ...{ payment_ref: null, pay_link_ref: null, pay_link_url: null, pay_link_due_at: null, charge_attempted_at: null, collected_at: null },
      email: pool.email,
      consent_text: pool.consent_text,
      deadline_at: deadline,
      last_error: charge ? null : m.eligible.length ? 'match_below_minimum' : 'nothing_to_match',
      created_at: iso(now),
      activated_at: iso(now),
      closed_at: charge ? null : iso(now),
    };
    const lines = m.lines.filter((l) => l.matched_cents > 0).map((l) => ({ ...l, pool_id: pool.id, match_pledge_id: id }));
    return store.insertMatchPledge(row, lines) ? { id, charge } : null;
  }

  /**
   * For every live pool, and every withdrawn one (P4: it still owes the items that shipped no later
   * than its withdrawal), every item it covers that shipped after the pool was accepted and whose
   * pledges are final (or whose pay-link window has passed): one match pledge, from pledges actually
   * collected, unique per (pool, item). Synchronous from reading what the pool has used to inserting
   * the match, so nothing can interleave and overspend its cap. A match too small to charge, or with
   * nothing to match, is still recorded (released) so the item counts as settled. One held up by a
   * pledge whose rail is switched off waits for the maintainer (settleMatchWithout), never settled here.
   */
  function settleMatches(now: Date) {
    let made = 0;
    const toCharge = new Set<string>();
    for (const pool of store.findPools({ status: ['active', 'withdrawn'] })) {
      if (!pool.accepted_at) continue;
      for (const f of poolFeatures(pool)) {
        const state = matchState(pool, f, now);
        if (!state || state.settling || state.stranded.length) continue;
        if (recordMatch(pool, f, state.work(), now)?.charge) {
          made++;
          toCharge.add(f.id);
        }
      }
    }
    return { made, toCharge };
  }

  /**
   * A match only switched-off rails hold up: the pledges in the way, the match without them, and what it
   * would be had they been collected (one that shipped too late for its own deadline never would be).
   * Null when it isn't held up, or something else is still unsettled.
   */
  function heldUpMatch(poolId: string, featureId: string, now = clock()) {
    const pool = store.getPool(poolId);
    const f = store.getFeature(featureId);
    if (!pool || !f || (pool.feature_id ? pool.feature_id !== f.id : pool.project_id !== f.project_id)) return null;
    const state = matchState(pool, f, now);
    if (!state || state.settling || !state.stranded.length) return null;
    const charged = (cents: number) => (cents >= MIN_MATCH_CENTS ? cents : 0);
    const rail = rails.byName(pool.rail);
    /** Whether the match itself can be charged now: false when the sponsor's own payment method is off here too. */
    const payable = Boolean(rail?.configured() && liveOf(rail) === pool.livemode);
    return { payable, leftOut: state.stranded, matchCents: charged(state.work().total), withThemCents: charged(state.work(state.stranded.filter((p) => !shippedLate(p, f))).total) };
  }

  /**
   * THE MAINTAINER (passkey) settles a held-up match without the pledges in its way, named one by one:
   * if any other is held up by now, or one of them no longer is, nothing happens. The pledges are left
   * as they are; if their rail comes back and they are collected, this match never covers them (one per
   * item, ever). Synchronous from the check to the record, like settleMatches.
   */
  async function settleMatchWithout(poolId: string, featureId: string, leaveOut: readonly string[], now = clock()) {
    const held = heldUpMatch(poolId, featureId, now);
    if (!held) throw new CoreError(409, 'match_not_held_up');
    if (held.leftOut.length !== new Set(leaveOut).size || !held.leftOut.every((p) => leaveOut.includes(p.id))) throw new CoreError(409, 'pledges_changed');
    if (!held.payable) throw new CoreError(409, 'match_rail_unavailable', { hint: "The sponsor's own payment method is switched off here too: nothing could be charged." });
    const pool = poolOrThrow(poolId);
    const f = store.getFeature(featureId)!;
    const made = recordMatch(pool, f, matchState(pool, f, now)!.work(), now);
    if (!made) throw new CoreError(409, 'match_not_held_up');
    if (made.charge) await chargeActive(featureId, now);
    await releasePoolMethods(now);
    return store.getPledge(made.id)!;
  }

  /**
   * Whether an item's ship falls in what a pool matches: strictly after the pool was accepted and, for
   * a withdrawn pool, strictly before the withdrawal (P4: an item that shipped before the sponsor or the
   * maintainer withdrew is still owed its match; one that ships after it never is). Times are kept to
   * the second, so a ship in the same second as either edge is out: a withdrawal in the ship's second
   * owes nothing (it may already have let the card go), and a ship in the acceptance's second is refused
   * by shipFeature (match_just_accepted) rather than left unmatched.
   */
  const shippedInScope = (pool: MatchPool, f: FundingState) =>
    Boolean(f.shipped_at && pool.accepted_at && f.shipped_at > pool.accepted_at && (pool.status !== 'withdrawn' || (pool.closed_at && f.shipped_at < pool.closed_at)));
  /**
   * Items a pool covers that shipped in scope (above) and have no match yet: their match is still to be
   * worked out. An item still inside its undo window counts: if the ship stands, its match is owed.
   * A live pool can't end while any is left, and a withdrawn pool keeps its card for them.
   */
  const itemsAwaitingMatch = (pool: MatchPool) =>
    poolFeatures(pool).filter((f) => (f.status === 'shipped' || f.status === 'shipping') && shippedInScope(pool, f) && !matchOn(pool, f.id));

  /**
   * What a pool still owes, for the sponsor's page, the withdrawal and the maintainer's stop: each item
   * that shipped in scope whose match isn't settled yet. For a live pool, "in scope" is as if it were
   * withdrawn at the end of the current second (`asOf`), so the page warns about a ship in this very
   * second too (at most one second too cautious, never too little). `state` says where the match is:
   * still to be worked out (`pending`, amount null), being charged or invoiced (`charging`), waiting on
   * the sponsor's pay link (`awaiting_payment`), or an invoice sent and not yet paid (`invoiced`).
   * An item inside its undo window is listed with `undoable` (the maintainer may still take it back).
   */
  function poolOwed(poolId: string, asOf = clock()) {
    const pool = store.getPool(poolId);
    if (!pool?.accepted_at || !['active', 'withdrawn'].includes(pool.status)) return [];
    const at = pool.status === 'withdrawn' ? pool.closed_at : iso(new Date(asOf.getTime() + 1000));
    const view: MatchPool = { ...pool, status: 'withdrawn', closed_at: at };
    const released = pool.collect_by === 'card' && Boolean(pool.method_released_at);
    const STATE: Record<string, 'charging' | 'awaiting_payment' | 'invoiced'> = { active: 'charging', charging: 'charging', promised: 'charging', invoicing: 'charging', action_required: 'awaiting_payment', invoiced: 'invoiced' };
    const out: { featureId: string; title: string; shippedAt: string; matchCents: number | null; undoable: boolean; state: 'pending' | 'charging' | 'awaiting_payment' | 'invoiced' }[] = [];
    for (const f of poolFeatures(pool)) {
      if ((f.status !== 'shipped' && f.status !== 'shipping') || !shippedInScope(view, f)) continue;
      const m = matchOn(pool, f.id);
      // An overdue invoice stays open (it can still be paid): still sent and not yet paid. A voided one is over.
      const state = m ? (m.status === 'unpaid' && m.collect_by === 'invoice' && m.last_error !== 'invoice_voided' ? 'invoiced' : STATE[m.status]) : 'pending';
      if (m ? !state : released) continue; // settled (or a card already let go: nothing can be made on it)
      out.push({ featureId: f.id, title: f.terms?.title ?? f.title, shippedAt: f.shipped_at!, matchCents: m ? m.amount_cents : null, undoable: f.status === 'shipping', state: state! });
    }
    return out;
  }

  /**
   * Whether a live pool could still match anything: an item it covers that is still open with
   * pledges started by its end date, or shipped (after acceptance) and not yet settled.
   */
  function poolStillMatching(pool: MatchPool) {
    if (itemsAwaitingMatch(pool).length) return true;
    return poolFeatures(pool).some(
      (f) => ['accepted', 'shipping'].includes(f.status) && cardPledges(f.id, pool.livemode).some((p) => (PLEDGED_STATUSES.includes(p.status) || p.status === 'pending') && p.created_at <= pool.ends_at),
    );
  }

  /**
   * Let each finished pool's card go at the provider, once no match on it can still be charged
   * (none active, charging or waiting on a pay link, and, for a withdrawn pool, no item that shipped
   * before the withdrawal still waiting for its match: P4). A failure is noted for the maintainer, and
   * retried by the next sweep.
   */
  async function releasePoolMethods(now: Date) {
    for (const pool of store.findPools({ status: POOL_FINAL })) {
      if (pool.collect_by !== 'card' || !pool.payment_method_ref || pool.method_released_at) continue;
      if (store.findPledges({ poolId: pool.id, status: ['active', 'charging', 'action_required'] }).length) continue;
      if (pool.status === 'withdrawn' && itemsAwaitingMatch(pool).length) continue; // P4: a match still owed needs the card
      try {
        const rail = rails.byName(pool.rail);
        if (!rail?.configured()) throw new Error('rail_unavailable');
        if (liveOf(rail) !== pool.livemode) throw new Error('mode_mismatch');
        await rail.release({ paymentMethodRef: pool.payment_method_ref, customerRef: pool.customer_ref });
        store.updatePool(pool.id, POOL_FINAL, { method_released_at: iso(now) });
      } catch (e) {
        store.updatePool(pool.id, POOL_FINAL, { last_error: `release_error: ${errText(e)}` });
      }
    }
  }

  /** The sweep's part for pools: end, cancel, settle matches, let cards go. */
  async function sweepPools(now: Date) {
    const out = { matched: 0, ended: 0, canceled: 0 };
    const m = settleMatches(now);
    out.matched = m.made;
    for (const fid of m.toCharge) await chargeActive(fid, now).catch(() => {});
    for (const pool of store.findPools({ status: ['active'] })) {
      if (Date.parse(pool.ends_at) >= now.getTime() || poolStillMatching(pool)) continue;
      if (store.updatePool(pool.id, ['active'], { status: 'ended', closed_at: iso(now) })) out.ended++;
    }
    // Never accepted by its end date: the offer lapses. A card checkout left open: abandoned.
    for (const pool of store.findPools({ status: ['offered'] })) {
      if (Date.parse(pool.ends_at) < now.getTime() && store.updatePool(pool.id, ['offered'], { status: 'canceled', closed_at: iso(now), last_error: 'offer_lapsed' })) out.canceled++;
    }
    const cutoff = now.getTime() - settings().abandonAfterMs;
    for (const pool of store.findPools({ status: ['pending'] })) {
      if (Date.parse(pool.created_at) > cutoff) continue;
      if (store.updatePool(pool.id, ['pending'], { status: 'canceled', closed_at: iso(now), last_error: 'checkout_abandoned' })) {
        out.canceled++;
        if (pool.checkout_ref) await abandonSetup(pool.rail, pool.checkout_ref);
      }
    }
    await releasePoolMethods(now);
    return out;
  }

  // ─── The sweep: deadlines, unfinished charges, pay-link windows, unfinished checkouts ──────

  /** On a timer, at boot and on demand. Idempotent. */
  async function sweep(now = clock()) {
    const out: { expired: number; released: number; unpaid: number; abandoned: number; confirmed: number; links: number; matched?: number; pools_ended?: number } = { expired: 0, released: 0, unpaid: 0, abandoned: 0, confirmed: 0, links: 0 };

    for (const id of store.featuresPastDeadline(iso(now))) {
      const r = await closeFeature(id, 'expired', 'deadline passed', now).catch(() => null); // null: raced a manual close
      if (r) (out.expired++, (out.released += r.released), (out.abandoned += r.canceled));
    }

    // Ships whose undo window has closed: final now, and charged.
    for (const id of store.featuresToSettle(iso(now))) await settleShip(id, now).catch(() => {});

    // Shipped requests with unfinished charges (a ship interrupted, or charges never heard back).
    for (const fid of new Set(store.findPledges({ status: ['active', 'charging', 'promised', 'invoicing'] }).map((p) => p.feature_id))) {
      if (store.getFeature(fid)?.status === 'shipped') await chargeActive(fid, now).catch(() => {});
    }

    // A pledge whose OWN deadline passed (its funder never got an extension notice) is released,
    // even while the request stays open under a later deadline. So is one left behind when the server
    // stopped part-way through releasing everyone (overdueRelease).
    const why = (p: Pledge, f: FundingState | undefined) => {
      if (f?.status === 'shipped' || f?.status === 'shipping') return null; // a ship judges it
      return (f && overdueRelease(p, f)) ?? (Date.parse(p.deadline_at) < now.getTime() ? 'pledge_deadline_passed' : null);
    };
    const items = new Map<string, FundingState | undefined>(); // each read once, and again before anything is released
    for (const p of store.findPledges({ status: RELEASABLE_STATUSES })) {
      if (!items.has(p.feature_id)) items.set(p.feature_id, store.getFeature(p.feature_id));
      if (!why(p, items.get(p.feature_id))) continue;
      const reason = why(p, store.getFeature(p.feature_id));
      if (reason && (await release(p, reason, now))) out.released++;
    }

    for (const p of store.findPledges({ status: ['action_required'] })) {
      const link = p.pay_link_ref && !p.pay_link_ref.startsWith(CREATING) ? p.pay_link_ref : null;
      if (p.pay_link_due_at && Date.parse(p.pay_link_due_at) <= now.getTime()) {
        // Before lapsing it, make sure the link wasn't paid (a lost "paid" webhook).
        const paid = link ? await rails.byName(p.rail)?.collect.payLinkStatus?.(link).catch(() => undefined) : undefined;
        if (paid?.paid) {
          await onPayLinkPaid({ rail: p.rail, pledgeId: p.id, payLinkRef: link!, paymentRef: paid.paymentRef, now });
          continue;
        }
        if (!store.updatePledge(p.id, { status: ['action_required'] }, { status: 'unpaid', closed_at: iso(now) })) continue;
        out.unpaid++;
        if (link) await withdrawPayLink(p.rail, link).catch((e) => note(p.id, `void_error: ${errText(e)}`));
        await releaseMethod(p.id);
      } else if (!link && (await ensurePayLink(p.id, now))?.pay_link_url) {
        out.links++; // a link that failed or was interrupted
      }
    }

    // Company invoices past due + grace: shown as unpaid, after one last look for a lost "paid".
    // Never voided here: the invoice stays payable, and a late payment is still collected.
    for (const p of store.findPledges({ status: ['invoiced'] })) {
      const lapse = p.pay_link_due_at ? addDays(new Date(p.pay_link_due_at), p.invoice_grace_days ?? DEFAULT_INVOICE_GRACE_DAYS) : null;
      if (!lapse || lapse.getTime() > now.getTime()) continue;
      const paid = p.pay_link_ref ? await rails.byName(p.rail)?.collect.payLinkStatus?.(p.pay_link_ref).catch(() => undefined) : undefined;
      if (paid?.paid) {
        await onPayLinkPaid({ rail: p.rail, pledgeId: p.id, payLinkRef: p.pay_link_ref!, paymentRef: paid.paymentRef, now });
        continue;
      }
      if (store.updatePledge(p.id, { status: ['invoiced'] }, { status: 'unpaid', closed_at: iso(now), last_error: 'invoice_overdue' })) out.unpaid++;
    }
    // An overdue invoice stays open, so it can still be paid late. If that payment's webhook is lost,
    // the sweep still finds it: money that arrived is never left unrecorded.
    for (const p of store.findPledges({ status: ['unpaid'] })) {
      if (p.collect_by !== 'invoice' || p.last_error !== 'invoice_overdue' || !p.pay_link_ref) continue;
      const rail = rails.byName(p.rail);
      if (!rail?.configured() || liveOf(rail) !== p.livemode) continue;
      const paid = await rail.collect.payLinkStatus?.(p.pay_link_ref).catch(() => undefined);
      if (paid?.paid) companyInvoicePaid(p, p.pay_link_ref, paid.paymentRef || p.pay_link_ref, now);
    }

    for (const p of store.findPledges({ status: ['pending'] })) {
      if (!p.checkout_ref || !rails.byName(p.rail)?.save.confirm) continue;
      const r = await confirmSetupWithProvider(p.id, now).catch(() => 'ignored');
      if (r === 'activated' || r === 'released') out.confirmed++;
    }

    const cutoff = iso(new Date(now.getTime() - settings().abandonAfterMs));
    for (const p of store.findPledges({ status: ['pending'], createdBefore: cutoff })) if (await cancelCheckout(p, now)) out.abandoned++;
    // Last, once this sweep's charges, reconciliations and lapses have landed: matches on items whose
    // pledges are final (charged at once), pools that ended, cards let go.
    const pools = await sweepPools(now).catch(() => ({ matched: 0, ended: 0, canceled: 0 }));
    // Reported only when there were any (the sweep's answer keeps its shape otherwise).
    if (pools.matched) out.matched = pools.matched;
    if (pools.ended) out.pools_ended = pools.ended;
    return out;
  }

  return {
    acceptFeature,
    extendDeadline,
    applyExtension,
    startPledge,
    startCompanyPledge,
    acceptCompanyPledge,
    declineCompanyPledge,
    releaseStuckPromise,
    retryStuckPromise,
    prepareCorrection,
    settled,
    startPool,
    acceptPool,
    declinePool,
    withdrawPool,
    poolOwed,
    settleMatches,
    heldUpMatch,
    settleMatchWithout,
    poolManageToken,
    setManageUrl,
    onInvoiceVoided,
    onSetupSaved,
    onSetupAbandoned,
    confirmSetupWithProvider,
    cancelPledge,
    shipFeature,
    chargeActive,
    ensurePayLink,
    onChargeSucceeded,
    onChargeFailed,
    onPayLinkPaid,
    onPaymentReversed,
    onPartialRefund,
    undoShip,
    settleShip,
    closeFeature,
    mergeFeature,
    manageToken,
    sweep,
    liveNow,
  };
}

export type Engine = ReturnType<typeof createEngine>;
