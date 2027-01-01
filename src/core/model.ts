/**
 * The pledge-on-ship records and their money rules: plain data and pure functions, no server,
 * database or environment, so anything that can hold these records can run the engine.
 *
 *   pending → active → charging → collected           (collected → disputed | refunded)
 *                    ↘ action_required (one pay link) → collected | unpaid
 *   pending → canceled (checkout abandoned)   ·   active → released (never charged)
 *
 * A company's promise (collect_by 'invoice') has no saved method, so it never takes the card path:
 *   promised ──(maintainer accepts; item ships; undo window closes)──▶ invoicing → invoiced → collected | unpaid
 *   promised → released (decline, expiry, withdrawn, not accepted by the ship)
 * It is never money until the invoice is paid: none of these statuses is in PLEDGED_STATUSES.
 */
export type PledgeStatus =
  | 'pending'
  | 'active'
  | 'charging'
  | 'action_required'
  | 'collected'
  | 'unpaid'
  | 'released'
  | 'canceled'
  | 'disputed'
  | 'refunded'
  /** A company's promise to pay an invoice if it ships (collect_by 'invoice'). Not money. */
  | 'promised'
  /** Claimed for invoicing (compare-and-set), so one invoice is made per promise. */
  | 'invoicing'
  /** The invoice was sent; waiting for the company to pay it. Still not money. */
  | 'invoiced';

/** How a pledge is collected: a saved card charged off-session, or an invoice sent at ship. */
export type CollectBy = 'card' | 'invoice';

export type FundingStatus = 'staged' | 'roadmap' | 'accepted' | 'shipping' | 'shipped' | 'declined' | 'expired' | 'merged';

export type FundingMode = 'none' | 'support' | 'pledges' | 'both';
export const pledgesAllowed = (mode: FundingMode) => mode === 'pledges' || mode === 'both';

/**
 * What funders agreed to, frozen onto a request when it is accepted: the money rules (policy.ts's
 * four, plus the pay-link window) and the text they pledged for. Changing the project's settings
 * later touches only requests accepted afterwards (S9).
 */
export interface Terms {
  funderCancel: 'before_charge' | 'never';
  deadlineExtension: 'keep_and_notify' | 'release_all' | 'forbid';
  lateShipCharges: boolean;
  goalAllOrNothing: boolean;
  goalCountsPromises?: boolean;
  payLinkDays: number;
  title: string;
  body: string | null;
}

export const DEFAULT_INVOICE_DUE_DAYS = 30;
export const DEFAULT_INVOICE_GRACE_DAYS = 30;

export interface Pledge {
  id: string;
  feature_id: string;
  amount_cents: number;
  currency: string;
  status: PledgeStatus;
  rail: string;
  /** 1 = real money, 0 = the provider's test/sandbox mode. Pledges never cross modes. */
  livemode: number;
  /** 'card' (a saved method) or 'invoice' (a company's promise). */
  collect_by: CollectBy;
  /** Invoice promises: when the maintainer accepted it (passkey). Only accepted ones are invoiced or shown. */
  accepted_at: string | null;
  /**
   * Invoice promises: the invoice timing this company agreed to when it promised (its consent text
   * names the due days), frozen on the promise itself. Null on card pledges.
   */
  invoice_due_days?: number | null;
  invoice_grace_days?: number | null;
  /** Invoice promises: failed attempts to make the invoice; at the limit it waits for the maintainer. */
  invoice_attempts?: number | null;
  /** Invoice promises: the claim of the attempt that may write now (each claim makes a new one). */
  invoice_claim?: string | null;
  /** Invoice promises: when it was first claimed (its idempotency keys date from then). */
  invoice_first_claim_at?: string | null;
  /**
   * A match pledge: the sponsor's match on one shipped item, worked out from pledges actually
   * collected (match_lines). It rides on the pool's saved card, or is invoiced, like any pledge.
   */
  pool_id?: string | null;
  checkout_ref: string | null;
  customer_ref: string | null;
  setup_ref: string | null;
  payment_method_ref: string | null;
  payment_ref: string | null;
  pay_link_ref: string | null;
  pay_link_url: string | null;
  pay_link_due_at: string | null;
  email: string | null;
  consent_text: string;
  /** The deadline its funder agreed to (the request's, or an extension they were told about). */
  deadline_at: string;
  last_error: string | null;
  created_at: string;
  activated_at: string | null;
  charge_attempted_at: string | null;
  collected_at: string | null;
  closed_at: string | null;
}

/** The part of a request the funding lifecycle reads and writes. */
export interface FundingState {
  id: string;
  project_id?: string | null;
  title: string;
  body?: string | null;
  status: FundingStatus;
  hidden: boolean;
  goal_cents: number | null;
  deadline_at: string | null;
  /** Frozen at acceptance; null on a request never accepted. */
  terms?: Terms | null;
  accepted_at?: string | null;
  shipped_at?: string | null;
  ship_url?: string | null;
  /** While shipping: charges run at this moment unless the ship is undone first. */
  charge_after?: string | null;
  /**
   * Shipped for good: charge the pledges, or release them all (its all-or-nothing goal was missed)?
   * Kept before the first pledge is touched, so a restart finishes the same answer. Null until then.
   * `charge` can stand for a while: pledges whose provider keys are missing here wait for them.
   */
  ship_outcome?: 'charge' | 'release' | null;
  closed_at?: string | null;
  close_reason?: string | null;
}

/** Money that counts as "pledged": a saved method, not yet collected or released. */
export const PLEDGED_STATUSES: readonly PledgeStatus[] = ['active', 'charging', 'action_required'];
export const BACKER_STATUSES: readonly PledgeStatus[] = [...PLEDGED_STATUSES, 'collected'];
/** A company promise waiting for the ship (or claimed for invoicing): shown as "promised", never as money. */
export const PROMISED_STATUSES: readonly PledgeStatus[] = ['promised', 'invoicing'];
/** Statuses a release can end: a saved card not yet charged, or a promise not yet invoiced. */
export const RELEASABLE_STATUSES: readonly PledgeStatus[] = ['active', 'promised'];

type Countable = Pick<Pledge, 'status' | 'amount_cents' | 'payment_method_ref' | 'payment_ref' | 'livemode'> & Partial<Pick<Pledge, 'collect_by' | 'accepted_at' | 'pool_id'>>;

/**
 * A request's board money. Pledged counts only with the provider's saved-method id, collected
 * only with its payment id, and only in the mode the board shows (S8). Company promises are
 * counted apart and only once the maintainer accepted them: promised (waiting for the ship) and
 * invoiced (sent, unpaid). Neither is money; a paid invoice is collected like any payment.
 */
export function featureMoney(pledges: Countable[], livemode: number) {
  const out = { pledged_cents: 0, collected_cents: 0, backers: 0, promised_cents: 0, invoiced_cents: 0, companies: 0 };
  for (const p of pledges) {
    if (p.livemode !== livemode) continue;
    // A sponsor's match counts only as money collected: never pledged, never a backer, never a promise.
    if (p.status === 'collected' && p.payment_ref) out.collected_cents += p.amount_cents;
    if (p.pool_id) continue;
    if (PLEDGED_STATUSES.includes(p.status) && p.payment_method_ref) out.pledged_cents += p.amount_cents;
    if (BACKER_STATUSES.includes(p.status) && p.payment_method_ref) out.backers++;
    if (p.collect_by === 'invoice' && p.accepted_at) {
      if (PROMISED_STATUSES.includes(p.status)) out.promised_cents += p.amount_cents;
      if (p.status === 'invoiced') out.invoiced_cents += p.amount_cents;
      if ([...PROMISED_STATUSES, 'invoiced', 'collected'].includes(p.status)) out.companies++;
    }
  }
  return out;
}

/** What covers an all-or-nothing goal, from an item's frozen terms: null when the goal is only a price signal. */
export type GoalRule = 'cards' | 'cards_and_promises' | null;
export const goalRule = (t: Partial<Terms> | null | undefined): GoalRule => (!t?.goalAllOrNothing ? null : t.goalCountsPromises ? 'cards_and_promises' : 'cards');

/**
 * How much of an item's goal is covered, as every surface shows and ranks it: real money (saved cards
 * and payments), and accepted company promises only where the item's terms count them toward the goal.
 */
export const coveredCents = (f: { pledged_cents: number; collected_cents: number; promised_cents?: number; all_or_nothing?: GoalRule }) =>
  Number(f.pledged_cents) + Number(f.collected_cents) + (f.all_or_nothing === 'cards_and_promises' ? Number(f.promised_cents ?? 0) : 0);

/**
 * What counts toward an item's goal when it is all or nothing, for a ship at `shippedAt`: card
 * pledges (saved, being charged or collected) and, where the item's frozen terms say so, company
 * promises the maintainer accepted. A promise that was withdrawn or declined counts for nothing; so does
 * a sponsor's match. Under those same terms, so does anything whose own deadline passed before the ship:
 * it would be released, not charged. (An item priced before them counts such a card, as it always did.)
 *
 * Real and test pledges are never added together, and the pledges say which count: the real ones if any
 * real pledge stands, else the test ones. Never the server's keys: with those missing, a goal that was
 * met would read as missed, and everyone would be released for good.
 */
export function towardGoal(pledges: Pledge[], terms: Pick<Terms, 'goalCountsPromises' | 'lateShipCharges'>, shippedAt: string) {
  const out = { cards: 0, promises: 0, total: 0 };
  const standing: readonly PledgeStatus[] = [...BACKER_STATUSES, ...PROMISED_STATUSES, 'invoiced'];
  const livemode = pledges.some((p) => p.livemode && !p.pool_id && standing.includes(p.status)) ? 1 : 0;
  for (const p of pledges) {
    if (p.livemode !== livemode || p.pool_id) continue;
    if (terms.goalCountsPromises && !terms.lateShipCharges && Date.parse(shippedAt) > Date.parse(p.deadline_at)) continue;
    if (p.collect_by === 'card') {
      if (BACKER_STATUSES.includes(p.status) && p.payment_method_ref) out.cards += p.amount_cents;
    } else if (terms.goalCountsPromises && p.accepted_at && [...PROMISED_STATUSES, 'invoiced', 'collected'].includes(p.status)) out.promises += p.amount_cents;
  }
  out.total = out.cards + out.promises;
  return out;
}

/** A pledge can be taken now: accepted, visible, deadline in the future. */
export const pledgesOpen = (f: Pick<FundingState, 'status' | 'hidden' | 'deadline_at'>, now: Date) =>
  f.status === 'accepted' && !f.hidden && Boolean(f.deadline_at) && Date.parse(f.deadline_at!) > now.getTime();

/** A refusal to show the caller; `status` is the HTTP status a server answers with. */
export class CoreError extends Error {
  constructor(
    public status: number,
    public code: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

/** ISO-8601 UTC without milliseconds (the shape SQLite's strftime writes). */
export const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
export const addDays = (d: Date, days: number) => new Date(d.getTime() + days * 86_400_000);

/** A public https link the pledgers can open: required to mark a request shipped. */
export function publicUrl(raw: string, maxLength = 2000): string {
  const s = String(raw ?? '').trim();
  if (!s) throw new CoreError(400, 'ship_url_required');
  if (s.length > maxLength) throw new CoreError(400, 'ship_url_too_long');
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new CoreError(400, 'ship_url_invalid');
  }
  const host = u.hostname.toLowerCase();
  const local =
    /(^|\.)(localhost|local|internal)$/.test(host) ||
    /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.startsWith('[');
  if (u.protocol !== 'https:' || local || !host.includes('.')) throw new CoreError(400, 'ship_url_must_be_public_https');
  return u.toString();
}

// ─── Matching pools ("a match" on the board) ─────────────────────────────────────────────────
/**
 * A sponsor's offer to match small pledges, never a balance: nothing is pooled or held (promise 4).
 *   pending (card checkout open) → offered (card saved, or an invoice sponsor's offer) →
 *   active (the maintainer accepted it, passkey) → ended (its end date passed and every item it
 *   could match has settled) | withdrawn (the sponsor, or the maintainer, stopped it)
 *   pending | offered → canceled (checkout abandoned; never accepted by its end date) | declined.
 * Its terms are fixed when it is offered and never edited: what the sponsor agreed to is what runs.
 */
export type PoolStatus = 'pending' | 'offered' | 'active' | 'ended' | 'withdrawn' | 'declined' | 'canceled';
export const POOL_FINAL: readonly PoolStatus[] = ['ended', 'withdrawn', 'declined', 'canceled'];

export interface MatchPool {
  id: string;
  project_id: string;
  /** One item, or null for every accepted item of the project. */
  feature_id: string | null;
  status: PoolStatus;
  collect_by: CollectBy;
  cap_cents: number;
  /** 100 = $1 for every $1 counted; 50 = 1:2; 200 = 2:1. */
  ratio_pct: number;
  /** Only the first this-many cents of each pledge are counted ("small pledges"). */
  per_pledge_cap_cents: number;
  /** Pledges saved after this aren't matched. */
  ends_at: string;
  currency: string;
  rail: string;
  livemode: number;
  checkout_ref: string | null;
  customer_ref: string | null;
  setup_ref: string | null;
  payment_method_ref: string | null;
  email: string | null;
  consent_text: string;
  /** Invoice-funded: the invoice timing the sponsor agreed to. */
  invoice_due_days: number | null;
  invoice_grace_days: number | null;
  /** Card-funded: days the sponsor has to pay if a match's charge fails (its consent says so). */
  pay_link_days?: number | null;
  accepted_at: string | null;
  created_at: string;
  activated_at: string | null;
  closed_at: string | null;
  /** When the saved card was let go at the provider (card pools, once nothing more can be charged). */
  method_released_at: string | null;
  last_error: string | null;
}

/** One collected pledge a match covered, and how much of the match it accounts for. */
export interface MatchLine {
  pool_id: string;
  match_pledge_id: string;
  pledge_id: string;
  counted_cents: number;
  matched_cents: number;
}

/** The smallest amount a card can be charged (Stripe's USD minimum, $0.50): a smaller match is not made. */
export const MIN_MATCH_CENTS = 50;

/**
 * A pledge counts toward a match if it was STARTED (its checkout opened) by the pool's end date, and
 * its card was saved no later than this after it. The bound is the provider's checkout expiry: a
 * Stripe Checkout session "can be anywhere from 30 minutes to 24 hours after Checkout Session
 * creation" and Upfund sets 31 minutes (src/rails/stripe.ts), so a card can't be saved later on
 * Stripe; an hour leaves room for that and for a slow webhook, and caps any other rail the same way.
 */
export const MATCH_SAVE_GRACE_MS = 3_600_000;

/** The end of a UTC calendar day, as stored ("2026-12-12T23:59:59Z"): a match's end date is always one. */
export const endOfUtcDay = (d: Date) => `${d.toISOString().slice(0, 10)}T23:59:59Z`;

/** May this pledge count toward this pool's match? Started by its end date, saved within the grace after it. */
export const startedInTime = (p: Pick<Pledge, 'created_at' | 'activated_at'>, endsAt: string) =>
  Boolean(p.activated_at) && p.created_at <= endsAt && Date.parse(p.activated_at!) <= Date.parse(endsAt) + MATCH_SAVE_GRACE_MS;

/**
 * A match on one item, from pledges collected on it: each counts up to the per-pledge cap, times
 * the ratio (rounded down per pledge), in the order they were saved, until the pool's remaining cap.
 */
export function computeMatch(pool: Pick<MatchPool, 'ratio_pct' | 'per_pledge_cap_cents'>, remainingCents: number, eligible: Pick<Pledge, 'id' | 'amount_cents'>[]) {
  const lines: { pledge_id: string; counted_cents: number; matched_cents: number }[] = [];
  let left = Math.max(0, remainingCents);
  for (const p of eligible) {
    const counted = Math.min(p.amount_cents, pool.per_pledge_cap_cents);
    const matched = Math.min(Math.floor((counted * pool.ratio_pct) / 100), left);
    left -= matched;
    lines.push({ pledge_id: p.id, counted_cents: counted, matched_cents: matched });
  }
  return { lines, total: lines.reduce((a, l) => a + l.matched_cents, 0) };
}
