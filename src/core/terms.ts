/**
 * The words a pledger agrees to: one source for the board, the checkout page and the record kept
 * on each pledge. Stripe requires, for charging a saved card later, the agreement to us initiating
 * the payment, its timing and how the amount is set; all three are in pledgeConsent().
 */
/** The merchant's name, as it may appear in consent (PLEDGE_MERCHANT_NAME is refused at start-up past this). */
export const MERCHANT_NAME_MAX = 60;
/**
 * Stripe shows a card's consent in Checkout's custom text, which takes at most 1,200 characters. A
 * match offer whose consent would be longer is refused (consent_too_long), never cut short.
 */
export const CARD_CONSENT_MAX = 1200;

const usd = (cents: number) => `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;

/** e.g. "24 December 2026", in UTC. */
export const longDate = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** An item's all-or-nothing goal, as its frozen terms count it. Null: the goal is only a price signal. */
export interface ConsentGoal {
  cents: number;
  countsPromises: boolean;
}
const goalClause = (goal: ConsentGoal | null | undefined, ending: string) =>
  goal
    ? ` This request is all or nothing: if it ships with card pledges${goal.countsPromises ? ' and accepted company promises (paid by invoice after it ships) together' : ''} below its ${usd(goal.cents)} goal, ${ending}.`
    : '';

export function howFundingWorks(merchant: string, defaultDays = 90): string {
  return [
    `${merchant} decides what gets built here. ${merchant} builds it, or a contributor does, who may be paid a share of the pledges.`,
    `Votes are free. They help decide which requests get accepted.`,
    `When ${merchant} accepts a request, it gets a price and a deadline (${defaultDays} days unless stated).`,
    `Then you can pledge toward it: you save a way to pay, and nothing is charged.`,
    `If the feature ships by the deadline, with a public link to the release, you are charged your pledge once.`,
    `If it doesn't ship by the deadline, or the request is declined, your pledge is released and you are never charged.`,
    `Nobody holds your money in the meantime.`,
  ].join(' ');
}

/** Shown at checkout and stored verbatim on the pledge (≤ 1200 chars for Stripe). */
export function pledgeConsent(p: { merchant: string; amountCents: number; featureTitle: string; deadlineAt: string; payLinkDays: number; goal?: ConsentGoal | null }): string {
  const amount = usd(p.amountCents);
  const title = p.featureTitle.length > 120 ? `${p.featureTitle.slice(0, 117)}...` : p.featureTitle;
  return (
    `You are pledging ${amount} toward "${title}". Nothing is charged today. ` +
    `You authorize ${p.merchant} to charge this payment method ${amount}, once, only if this feature is marked ` +
    `shipped with a public link on or before ${longDate(p.deadlineAt)}. If it is not shipped by then, or the ` +
    `request is declined, the pledge is released and you are never charged.` +
    `${goalClause(p.goal, 'your pledge is released and you are never charged')} If the charge fails when it ` +
    `ships, you will get one payment link and ${p.payLinkDays} days to pay it; otherwise the pledge lapses.`
  );
}

/**
 * What a company agrees to when it promises to pay by invoice, stored verbatim on the promise.
 * No card is taken, so nothing is authorized to be charged: it is a promise to pay an invoice
 * sent only if the feature ships in time.
 */
export function companyConsent(p: { merchant: string; amountCents: number; featureTitle: string; deadlineAt: string; email: string; dueDays: number; goal?: ConsentGoal | null }): string {
  const amount = usd(p.amountCents);
  const title = p.featureTitle.length > 120 ? `${p.featureTitle.slice(0, 117)}...` : p.featureTitle;
  return (
    `You promise to pay ${amount} toward "${title}" if it is marked shipped with a public link on or before ` +
    `${longDate(p.deadlineAt)}. Nothing is charged or invoiced today. When it ships, ${p.merchant} will email an ` +
    `invoice to ${p.email}, due in ${p.dueDays} days. If it doesn't ship by then, or the request is declined, the ` +
    `promise is released and no invoice is sent.${goalClause(p.goal, 'your promise is released and no invoice is sent')} You can withdraw it at any time before the invoice is sent.`
  );
}

export function matchConsent(p: {
  merchant: string;
  scope: string;
  capCents: number;
  ratioPct: number;
  perPledgeCapCents: number;
  endsAt: string;
  collectBy: 'card' | 'invoice';
  email?: string | null;
  dueDays?: number | null;
  payLinkDays?: number | null;
}): string {
  // ratio_pct is cents matched per dollar counted: 100 is "$1 for every $1", 50 is "$0.50 for every $1".
  const rate = `${usd(p.ratioPct)} for every $1`;
  const how =
    p.collectBy === 'card'
      ? `You authorize ${p.merchant} to charge this card once for each item you match that ships, after its pledges have been collected`
      : `${p.merchant} will email an invoice to ${p.email}, due in ${p.dueDays} days, once for each item you match that ships, after its pledges have been collected`;
  const ifUnpaid =
    p.collectBy === 'card'
      ? `If the card can't be charged then, you will be emailed one request to pay that match, due in ${p.payLinkDays} days; if it isn't paid by then, that match lapses and nothing more is asked for it. `
      : `If an invoice isn't paid, it shows as unpaid to the maintainer and stays open; nothing more is asked for it. `;
  return (
    `You offer to match pledges on ${p.scope}: ${rate}, counting up to ${usd(p.perPledgeCapCents)} of each pledge, for pledges started by the end of ` +
    `${longDate(p.endsAt)} (UTC) whose card is saved within an hour after that, on items that ship after the maintainer accepts this offer, and ` +
    `never more than ${usd(p.capCents)} in total (a match that is released, by you or the maintainer, no longer counts toward that; one that ` +
    `fails or goes unpaid still does). ` +
    `Nothing is charged today. ${how}: the match is worked out only on pledges actually collected, never on pledges that fail, lapse or are ` +
    `released. ${ifUnpaid}You can withdraw this offer at any time from your link: items that ship after that are not matched; ` +
    `items that shipped before it still are, and are ${p.collectBy === 'card' ? 'charged' : 'invoiced'} as above.`
  );
}
