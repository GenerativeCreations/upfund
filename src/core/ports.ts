/**
 * The engine's three ports: storage, payment rails, and a way to tell funders things.
 * The server implements them on SQLite, Stripe/PayPal and email; tests implement them in memory.
 */
import type { FundingState, MatchLine, MatchPool, Pledge, PledgeStatus, PoolStatus } from './model';

// ─── Storage ──────────────────────────────────────────────────────────────────────────────────
// The one hard requirement: both `update…` methods are compare-and-set. They change the row only
// if every field in `expect` matches right now, and say whether they did. No double charge and no
// charge after release both rest on that.

/** Conditions a compare-and-set must see. `status` matches any listed; `null` means "is empty". */
export interface PledgeExpect {
  status?: readonly PledgeStatus[];
  rail?: string;
  pay_link_ref?: string | null;
  charge_attempted_at?: string | null;
  deadline_at?: string;
  accepted_at?: string | null;
  /** The claim of the invoicing attempt that may write (company promises). */
  invoice_claim?: string | null;
}

export interface PledgeQuery {
  featureId?: string;
  status?: readonly PledgeStatus[];
  rail?: string;
  paymentRef?: string;
  /** created_at <= this ISO time */
  createdBefore?: string;
  /** The match pledges of one pool. */
  poolId?: string;
}

export interface PoolQuery {
  status?: readonly PoolStatus[];
  projectId?: string;
}

export interface PledgeStore {
  getFeature(id: string): FundingState | undefined;
  updateFeature(id: string, expectStatus: readonly string[], patch: Partial<Omit<FundingState, 'id' | 'title'>>): boolean;
  /** Accepted requests whose deadline is strictly before `nowIso` ("on or before" is still open). */
  featuresPastDeadline(nowIso: string): string[];
  /** Shipping requests whose undo window has closed (charge_after <= `nowIso`). */
  featuresToSettle(nowIso: string): string[];
  getPledge(id: string): Pledge | undefined;
  insertPledge(p: Pledge): void;
  updatePledge(id: string, expect: PledgeExpect, patch: Partial<Omit<Pledge, 'id'>>): boolean;
  findPledges(q: PledgeQuery): Pledge[];
  /** A company promise's billing details (private), needed only to make its invoice at ship. */
  billingOf?(pledgeId: string): BillingDetails | undefined;

  // Matching pools. Both update methods are compare-and-set, like the pledge ones.
  getPool(id: string): MatchPool | undefined;
  insertPool(p: MatchPool): void;
  updatePool(id: string, expectStatus: readonly PoolStatus[], patch: Partial<Omit<MatchPool, 'id'>>): boolean;
  findPools(q: PoolQuery): MatchPool[];
  /**
   * Insert a match pledge with its lines, atomically, only if its pool has none on that item yet
   * (a unique (pool, item) index). An invoice-funded match gets the pool's billing details as its
   * own. False if one exists already.
   */
  insertMatchPledge(p: Pledge & { pool_id: string }, lines: MatchLine[]): boolean;
  matchLines(q: { poolId?: string; matchPledgeId?: string }): MatchLine[];
  /** A project's requests, for a pool that matches every item of it. */
  findFeatures(q: { projectId: string }): FundingState[];
}

/**
 * Who a company invoice is made out to. Private: the maintainer's eyes and the provider only. Every
 * field is the company's own text (stranger text), passed to the provider as data, never shown
 * publicly; the only public trace is a "funded by" name the maintainer approved separately.
 */
export interface BillingDetails {
  name: string;
  email: string;
  poNumber: string | null;
  reference: string | null;
  address: { line1?: string; line2?: string; city?: string; postal_code?: string; state?: string; country?: string } | null;
  taxId: { type: string; value: string } | null;
  /** Bumped when the maintainer corrects the details, so the provider makes a fresh customer. */
  revision: number;
  /** The maintainer corrected the billing email and the company hasn't confirmed it yet: invoice nothing. */
  holdForConfirmation?: boolean;
}

// ─── Rails ────────────────────────────────────────────────────────────────────────────────────
// A payment method a pledge can ride on, in three verbs. Rails never decide anything: the engine
// calls them and owns every state change; their webhooks are parsed outside and handed back.
//   save     put a method on file without charging it. Nothing moves.
//   collect  charge it once, when the request ships (off-session, idempotent per pledge).
//   release  let it go, so it can never be charged.

export interface SavedMethod {
  checkoutRef: string | null;
  customerRef: string | null;
  setupRef: string | null;
  paymentMethodRef: string;
  email: string | null;
}

export type ChargeResult =
  /** Accepted. `settled`: the provider already reports the money moved (used when reconciling). */
  | { ok: true; paymentRef: string; settled: boolean }
  /** Declined, needs the customer (3-D Secure), or can never succeed as sent. */
  | { ok: false; code: string; paymentRef: string | null };

export type PaymentStatus = 'succeeded' | 'pending' | 'failed' | 'refunded' | 'partially_refunded' | 'unknown';

export interface PledgeRail {
  name: string;
  /** Has what it needs to run (keys, webhook secret). */
  configured(): boolean;
  /** Test/sandbox vs real money. Stored on every pledge; pledges never cross modes. */
  testMode(): boolean;
  save: {
    start(p: {
      pledgeId: string;
      amountCents: number;
      featureTitle: string;
      consentText: string;
      successUrl: string;
      cancelUrl: string;
      /** The consent says "this card" (a match offer): offer no other way to pay. */
      cardOnly?: boolean;
    }): Promise<{ url: string; checkoutRef: string; customerRef?: string }>;
    /** Close an unfinished setup (best effort). */
    abandon?(checkoutRef: string): Promise<void>;
    /** For providers with no "saved" webhook (PayPal): ask, server to server, and finish saving. */
    confirm?(p: { pledgeId: string; checkoutRef: string }): Promise<SavedMethod | 'pending' | 'gone'>;
  };
  collect: {
    /**
     * Charge once, off-session. Idempotent per pledge: if the provider already has a charge for it,
     * return that one. Throws only for errors worth retrying (network, 5xx).
     */
    charge(p: {
      pledgeId: string;
      amountCents: number;
      customerRef: string | null;
      paymentMethodRef: string;
      email: string | null;
      description: string;
    }): Promise<ChargeResult>;
    /** What the provider says about a payment it has (reconciling a lost webhook). Never charges. */
    status?(paymentRef: string): Promise<PaymentStatus>;
    /** One pay link for a charge that needs the pledger. Idempotent per pledge. */
    payLink?(p: {
      pledgeId: string;
      amountCents: number;
      customerRef: string | null;
      email: string | null;
      description: string;
      daysUntilDue: number;
    }): Promise<{ url: string; ref: string }>;
    payLinkStatus?(ref: string): Promise<{ paid: true; paymentRef: string | null } | { paid: false }>;
    withdrawPayLink?(ref: string): Promise<void>;
    /**
     * A company's invoice, sent at ship (after the undo window), due in N days. Idempotent per
     * pledge: if the provider already has an invoice for it, return that one (never a second).
     * `customerRef` is the customer an earlier attempt made, if any; the answer says which it used.
     * A rail without this verb can't take company promises.
     */
    invoice?(p: {
      pledgeId: string;
      amountCents: number;
      /** The customer an earlier attempt recorded, if any. */
      customerRef: string | null;
      /** The invoice an earlier attempt recorded, if any: resumed (finalized, sent), never duplicated. */
      invoiceRef: string | null;
      billing: BillingDetails;
      description: string;
      daysUntilDue: number;
      /**
       * Whether nothing could have been made by an earlier attempt that wasn't recorded: this is
       * the promise's first attempt, or its idempotency keys (from its first attempt, under 24
       * hours ago) still protect a retry. When false and nothing is recorded, a lost invoice can
       * only be found by search; if search is unavailable the attempt must not make a new one.
       */
      safeWithoutSearch: boolean;
      /**
       * The attempt's link to its claim. `customer`/`invoice` record each object the moment the
       * provider made it, and answer whether this attempt still owns the promise; `still()` asks
       * the same before any step with an outside effect (create, finalize, send). When the answer is
       * no, the rail stops and throws InvoiceAbandoned with whatever it made, for the engine to
       * withdraw. (A retry can come days later, after the provider forgot its idempotency keys.)
       */
      remember: { customer(ref: string): boolean; invoice(ref: string): boolean; still(): boolean };
    }): Promise<{ url: string; ref: string; customerRef: string; warnings?: string[]; paid?: { paymentRef: string | null }; voided?: boolean; missing?: boolean }>;
    /**
     * Every invoice the provider has for a pledge (by metadata search), live or not. Used before a
     * promise is released or its billing corrected, so no unrecorded invoice is left behind.
     * Throws if search is unavailable; the caller says so rather than guessing.
     */
    findInvoices?(pledgeId: string): Promise<{ ref: string; status: 'draft' | 'open' | 'paid' | 'void' | 'uncollectible' }[]>;
  };
  release(p: { paymentMethodRef: string; customerRef: string | null }): Promise<void>;
}

export interface RailSource {
  /** A ready rail by name, or the default ready rail when no name is given. */
  pick(name?: string | null): PledgeRail | undefined;
  /** A rail by name even if it is not ready (for pledges already on it). */
  byName(name: string): PledgeRail | undefined;
}

// ─── Funder notices ───────────────────────────────────────────────────────────────────────────

export type PledgeNotice = DeadlineNotice | MatchWithdrawnNotice;

/**
 * One sponsor's match on the funder's item was withdrawn (or no longer reaches it: a ship taken back
 * after the withdrawal): their pledge is unchanged, and they may cancel it. Which match, and which
 * other live matches still apply to this pledge, so the words can be true either way; the server names
 * each one as the board does.
 */
export interface MatchWithdrawnNotice {
  kind: 'match_withdrawn';
  pledgeId: string;
  email: string | null;
  featureTitle: string;
  amountCents: number;
  manageUrl: string;
  /** The match that was withdrawn. */
  poolId: string;
  /** Other live matches that still count this pledge (same item scope, same mode, started by their end date). */
  otherPoolIds: string[];
}

export interface DeadlineNotice {
  kind: 'deadline_extended';
  pledgeId: string;
  /** A company's promise (paid by invoice), not a saved card: the notice says so. */
  company?: boolean;
  email: string | null;
  featureTitle: string;
  amountCents: number;
  oldDeadline: string;
  newDeadline: string;
  /** One-click manage/cancel link for this funder. */
  manageUrl: string;
}

export interface Notifier {
  /** `delivered` only when the funder has actually been sent it (not merely queued). */
  send(n: PledgeNotice): Promise<{ delivered: boolean }>;
}

/**
 * Thrown by a rail's invoice() when its attempt no longer owns the promise (it was released,
 * corrected or taken over). `made` is the invoice it had already made, if any: the engine withdraws
 * it unless the promise's record references it.
 */
export class InvoiceAbandoned extends Error {
  constructor(public made: string | null) {
    super('invoice_attempt_abandoned');
    this.name = 'InvoiceAbandoned';
  }
}
