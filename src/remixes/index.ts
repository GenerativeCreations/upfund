/**
 * Remix sales: one price, one payment, and a part for everyone whose work is in it (split.ts).
 *
 * TEST MONEY ONLY. A live Stripe key is refused here, whatever switches are set: before real money
 * moves, a lawyer has to write the licence that says what a remixer may do and what is owed.
 *
 *   The sheet   what was made from what, who made it and what each source gets. Fixed when the sale
 *               opens: a split can't change under people who already agreed to it.
 *   A payee     a creator who can be paid. The owner's own part simply stays in this account.
 *   A sale      open -> paid -> (refunded | disputed). Stripe's webhook is what makes it paid.
 *   A payout    one creator's part of one sale: waiting -> sent -> taken_back, or failed (retried).
 *
 * What is split is the price less the card fee, so the parts never add up to more than came in.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type Stripe from 'stripe';
import { CoreError } from '../core';
import { db, inTransaction, uid } from '../db';
import { railByName, type StripeRail } from '../rails';
import { sheetProblem, splitSale, type Sheet } from './split';

db.exec(`
  CREATE TABLE IF NOT EXISTS remix_payees (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, country TEXT NOT NULL, token_hash TEXT NOT NULL, account TEXT, ready INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS remix_offers (id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL, price_cents INTEGER NOT NULL, sheet TEXT NOT NULL, payees TEXT NOT NULL, delivery_url TEXT, closed_at TEXT, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS remix_sales (id TEXT PRIMARY KEY, offer_id TEXT NOT NULL, status TEXT NOT NULL, token_hash TEXT NOT NULL, checkout_ref TEXT, payment_ref TEXT, charge_ref TEXT, price_cents INTEGER NOT NULL, fee_cents INTEGER, back_cents INTEGER NOT NULL DEFAULT 0, round INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, paid_at TEXT);
  CREATE TABLE IF NOT EXISTS remix_payouts (sale_id TEXT NOT NULL, work TEXT NOT NULL, payee TEXT NOT NULL, cents INTEGER NOT NULL, status TEXT NOT NULL, transfer_ref TEXT, back_cents INTEGER NOT NULL DEFAULT 0, error TEXT, PRIMARY KEY (sale_id, work));
  CREATE INDEX IF NOT EXISTS idx_remix_sales_payment ON remix_sales(payment_ref);
  CREATE INDEX IF NOT EXISTS idx_remix_payouts_status ON remix_payouts(status);
`);

/** The owner of this Upfund: their part stays in the account that was paid. */
export const OWNER = 'owner';
export const MIN_PRICE_CENTS = 100;
export const MAX_PRICE_CENTS = 100_000;

interface Payee { id: string; name: string; email: string; country: string; token_hash: string; account: string | null; ready: number }
interface Offer { id: string; slug: string; title: string; price_cents: number; sheet: string; payees: string; delivery_url: string | null; closed_at: string | null }
interface Sale { id: string; offer_id: string; status: 'open' | 'paid' | 'refunded' | 'disputed'; token_hash: string; payment_ref: string | null; charge_ref: string | null; price_cents: number; fee_cents: number | null; back_cents: number; round: number; created_at: string }
interface Payout { sale_id: string; work: string; payee: string; cents: number; status: 'kept' | 'waiting' | 'sent' | 'taken_back' | 'failed'; transfer_ref: string | null; back_cents: number; error: string | null }

const one = <T>(sql: string, ...v: (string | number | null)[]) => db.prepare(sql).get(...v) as T | undefined;
const all = <T>(sql: string, ...v: (string | number | null)[]) => db.prepare(sql).all(...v) as unknown as T[];
const run = (sql: string, ...v: (string | number | null)[]) => Number(db.prepare(sql).run(...v).changes);
const now = () => new Date().toISOString();
const secret = () => randomBytes(24).toString('base64url');
const hash = (s: string) => createHash('sha256').update(s).digest('base64url');
const matches = (token: unknown, hashed: string) => { const a = Buffer.from(hash(String(token ?? ''))), b = Buffer.from(hashed); return a.length === b.length && timingSafeEqual(a, b); };
const sheetOf = (o: Offer) => JSON.parse(o.sheet) as Sheet;

/** Stripe, and only with test money. */
export function testRail(): StripeRail {
  const rail = railByName('stripe') as StripeRail | undefined;
  if (rail?.livemode) throw new CoreError(403, 'remix_sales_are_test_only', { hint: 'Remix sales take no real money yet. Use a Stripe test key.' });
  if (!rail?.configured()) throw new CoreError(503, 'stripe_not_configured');
  return rail;
}

// ─── Creators ─────────────────────────────────────────────────────────────────────────────────

/** Adds a creator. The link is theirs: whoever has it says where the money goes. */
export function addPayee(p: { name: string; email: string; country: string }, base: string) {
  const id = uid(), token = secret();
  run('INSERT INTO remix_payees (id, name, email, country, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, p.name.trim(), p.email.trim(), p.country.toLowerCase(), hash(token), now());
  return { id, name: p.name.trim(), link: `${base}/remix/payee/${id}?t=${token}` };
}
export function payeeByLink(id: string, token: unknown): Payee {
  const p = one<Payee>('SELECT * FROM remix_payees WHERE id = ?', id);
  if (!p || !matches(token, p.token_hash)) throw new CoreError(404, 'link_not_valid');
  return p;
}
/** Where to send the creator: Stripe's own page. */
export async function onboard(p: Payee, link: string): Promise<string> {
  const { connect } = testRail();
  const account = p.account ?? (await connect.createPayee({ payeeId: p.id, name: p.name, email: p.email, country: p.country }));
  run('UPDATE remix_payees SET account = ? WHERE id = ?', account, p.id);
  return connect.onboardingUrl({ account, returnUrl: link, refreshUrl: link });
}
/** Asks Stripe, because coming back from its page doesn't mean that all of it was filled in. */
export async function checkPayee(p: Payee): Promise<boolean> {
  const ready = Boolean(p.account) && (await testRail().connect.payeeReady(p.account!));
  run('UPDATE remix_payees SET ready = ? WHERE id = ?', ready ? 1 : 0, p.id);
  return ready;
}

// ─── Offers ───────────────────────────────────────────────────────────────────────────────────

export interface OfferInput { slug: string; priceCents: number; sheet: Sheet; payees: Record<string, string>; deliveryUrl?: string }
/** Everyone has to be payable before it opens, so nobody's money is ever held for them here. */
export function checkOffer(i: OfferInput) {
  testRail();
  if (i.slug === 'payee' || i.slug === 'receipt') throw new CoreError(409, 'slug_reserved');
  if (one('SELECT 1 AS x FROM remix_offers WHERE slug = ?', i.slug)) throw new CoreError(409, 'slug_taken');
  if (!Number.isInteger(i.priceCents) || i.priceCents < MIN_PRICE_CENTS || i.priceCents > MAX_PRICE_CENTS) throw new CoreError(400, 'price_out_of_range', { min_cents: MIN_PRICE_CENTS, max_cents: MAX_PRICE_CENTS });
  const wrong = sheetProblem(i.sheet);
  if (wrong) throw new CoreError(400, wrong);
  // By a very large price: a cent can go to a work after the card fee that gets none of the full price.
  for (const p of splitSale(1_000_000_000, i.sheet)) {
    const who = i.payees[p.work];
    if (!p.cents || who === OWNER) continue;
    const payee = who ? one<Payee>('SELECT * FROM remix_payees WHERE id = ?', who) : undefined;
    if (!payee) throw new CoreError(400, 'payee_missing', { work: p.work, title: i.sheet.works.find((w) => w.work === p.work)!.title });
    if (!payee.ready) throw new CoreError(409, 'payee_not_ready', { payee: payee.name });
  }
}
export function openOffer(i: OfferInput) {
  checkOffer(i);
  run('INSERT INTO remix_offers (id, slug, title, price_cents, sheet, payees, delivery_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', uid(), i.slug, i.sheet.title, i.priceCents, JSON.stringify(i.sheet), JSON.stringify(i.payees), i.deliveryUrl ?? null, now());
  return { slug: i.slug };
}
export function closeOffer(slug: string) {
  if (!run('UPDATE remix_offers SET closed_at = ? WHERE slug = ? AND closed_at IS NULL', now(), slug)) throw new CoreError(404, 'offer_not_found');
  return { closed: true };
}
export function offerBySlug(slug: string) {
  const o = one<Offer>('SELECT * FROM remix_offers WHERE slug = ?', slug);
  return o && { ...o, sheet: sheetOf(o), parts: splitSale(o.price_cents, sheetOf(o)) };
}
export function offers() {
  return all<Offer>('SELECT * FROM remix_offers ORDER BY created_at').map((o) => ({
    slug: o.slug, title: o.title, price_cents: o.price_cents, closed: Boolean(o.closed_at),
    sales: all<Sale>("SELECT * FROM remix_sales WHERE offer_id = ? AND status != 'open' ORDER BY created_at", o.id).map((s) => ({
      id: s.id, status: s.status, price_cents: s.price_cents, fee_cents: s.fee_cents, refunded_cents: s.back_cents,
      payouts: payoutsOf(s.id).map((p) => ({ title: sheetOf(o).works.find((w) => w.work === p.work)?.title, cents: p.cents, status: p.status, taken_back_cents: p.back_cents, error: p.error })),
    })),
  }));
}
export const payees = () => all<Payee>('SELECT * FROM remix_payees ORDER BY created_at').map((p) => ({ id: p.id, name: p.name, ready: Boolean(p.ready) }));

// ─── A sale ───────────────────────────────────────────────────────────────────────────────────

export const usd = (c: number) => `$${(c / 100).toFixed(2)}`;

export async function buy(slug: string, base: string): Promise<string> {
  const o = offerBySlug(slug);
  if (!o) throw new CoreError(404, 'offer_not_found');
  if (o.closed_at) throw new CoreError(409, 'offer_closed');
  const { connect } = testRail(), id = uid(), token = secret();
  run("INSERT INTO remix_sales (id, offer_id, status, token_hash, price_cents, created_at) VALUES (?, ?, 'open', ?, ?, ?)", id, o.id, hash(token), o.price_cents, now());
  const s = await connect.checkout({ saleId: id, title: o.title, cents: o.price_cents, successUrl: `${base}/remix/receipt/${id}?t=${token}`, cancelUrl: `${base}/remix/${slug}`, note: `Part of this goes to everyone whose work is in it: ${o.sheet.works.map((w) => w.creator || w.title).slice(0, 12).join(', ')}.` });
  run('UPDATE remix_sales SET checkout_ref = ? WHERE id = ?', s.id, id);
  return s.url;
}
export function receipt(id: string, token: unknown) {
  const s = one<Sale>('SELECT * FROM remix_sales WHERE id = ?', id);
  if (!s || !matches(token, s.token_hash)) throw new CoreError(404, 'link_not_valid');
  return { sale: s, offer: offerById(s.offer_id), payouts: payoutsOf(id) };
}
const offerById = (id: string) => { const o = one<Offer>('SELECT * FROM remix_offers WHERE id = ?', id)!; return { ...o, sheet: sheetOf(o) }; };
const payoutsOf = (sale: string) => all<Payout>('SELECT * FROM remix_payouts WHERE sale_id = ? ORDER BY rowid', sale);

/** One thing at a time for each sale: a refund may come while its transfers are still being made. */
const busy = new Map<string, Promise<unknown>>();
function inTurn<T>(sale: string, work: () => Promise<T>): Promise<T> {
  const mine = (busy.get(sale) ?? Promise.resolve()).catch(() => {}).then(work);
  busy.set(sale, mine);
  void mine.catch(() => {}).finally(() => busy.get(sale) === mine && busy.delete(sale));
  return mine;
}

async function paid(rail: StripeRail, id: string, paymentRef: string): Promise<string> {
  const s = one<Sale>('SELECT * FROM remix_sales WHERE id = ?', id);
  if (!s) return 'unknown_sale';
  if (s.status === 'open') {
    const p = await rail.connect.payment(paymentRef);
    if (!p) throw new Error('remix: Stripe has not settled this payment yet'); // it sends the event again
    if (p.cents !== s.price_cents) throw new Error('remix: paid another amount than the price');
    const o = offerById(s.offer_id), to = JSON.parse(o.payees) as Record<string, string>;
    // The parts are written down before any money moves, so a crash can't make them anew or twice.
    inTransaction(() => {
      if (!run("UPDATE remix_sales SET status = ?, payment_ref = ?, charge_ref = ?, fee_cents = ?, back_cents = ?, paid_at = ? WHERE id = ? AND status = 'open'", p.refundedCents >= p.cents ? 'refunded' : 'paid', paymentRef, p.chargeRef, p.feeCents, p.refundedCents, now(), id)) return;
      for (const part of splitSale(Math.max(0, p.cents - p.feeCents), o.sheet)) if (part.cents) run('INSERT INTO remix_payouts (sale_id, work, payee, cents, status) VALUES (?, ?, ?, ?, ?)', id, part.work, to[part.work], part.cents, to[part.work] === OWNER ? 'kept' : 'waiting');
    });
  }
  return send(rail, id);
}

/** Pays whoever still waits. One creator's trouble doesn't keep the others from being paid. */
async function send(rail: StripeRail, id: string): Promise<string> {
  const s = one<Sale>('SELECT * FROM remix_sales WHERE id = ?', id)!;
  if (s.status !== 'paid') return takeBack(rail, id);
  const o = offerById(s.offer_id);
  let failed = 0;
  for (const p of payoutsOf(id)) {
    if (p.status !== 'waiting' && p.status !== 'failed') continue;
    try {
      const account = one<Payee>('SELECT * FROM remix_payees WHERE id = ?', p.payee)?.account;
      if (!account) throw new Error('This creator has no account yet.');
      const ref = await rail.connect.transfer({ key: `${id}-${p.work}-${s.round}`, saleId: id, chargeRef: s.charge_ref!, account, cents: p.cents, description: `${o.sheet.works.find((w) => w.work === p.work)!.title}, in ${o.title}` });
      run("UPDATE remix_payouts SET status = 'sent', transfer_ref = ?, back_cents = 0, error = NULL WHERE sale_id = ? AND work = ?", ref, id, p.work);
    } catch (e) {
      failed++;
      run("UPDATE remix_payouts SET status = 'failed', error = ? WHERE sale_id = ? AND work = ?", String((e as Error).message ?? e).slice(0, 300), id, p.work);
    }
  }
  if (s.back_cents) return takeBack(rail, id); // a part of it was given back before all were paid
  return failed ? `paid, ${failed} payout(s) to try again` : 'paid';
}

/** Takes from everyone the same part of theirs as the buyer got back. */
async function takeBack(rail: StripeRail, id: string): Promise<string> {
  const s = one<Sale>('SELECT * FROM remix_sales WHERE id = ?', id)!;
  let failed = 0;
  for (const p of payoutsOf(id)) {
    const back = Math.floor((p.cents * s.back_cents) / s.price_cents), whole = back >= p.cents;
    if (p.payee === OWNER || p.back_cents >= back) continue;
    const key = `${id}-${p.work}-${s.round}`;
    try {
      // One that has no transfer here may still have one at Stripe, when its answer never came back.
      const ref = p.transfer_ref ?? (whole ? await rail.connect.findTransfer({ key, saleId: id }) : undefined);
      if (!ref) {
        // Nothing was sent, and with all of it given back nothing will be.
        if (whole) run("UPDATE remix_payouts SET status = 'taken_back', back_cents = ?, error = NULL WHERE sale_id = ? AND work = ?", back, id, p.work);
        continue;
      }
      run('UPDATE remix_payouts SET transfer_ref = ? WHERE sale_id = ? AND work = ?', ref, id, p.work);
      await rail.connect.takeBack({ key, transferRef: ref, cents: back });
      run('UPDATE remix_payouts SET status = ?, back_cents = ?, error = NULL WHERE sale_id = ? AND work = ?', whole ? 'taken_back' : 'sent', back, id, p.work);
    } catch (e) {
      failed++; // They may have spent it. The owner has given it back already, so this stays to be tried again.
      run('UPDATE remix_payouts SET error = ? WHERE sale_id = ? AND work = ?', `Not taken back yet: ${String((e as Error).message ?? e).slice(0, 250)}`, id, p.work);
    }
  }
  return `${s.status}${failed ? `, ${failed} payout(s) not taken back yet` : ''}`;
}

/** Tries again whatever did not go through. The owner asks for it, and the hourly sweep does it too. */
export async function retryPayouts(): Promise<{ tried: number; left: number }> {
  const due = () => all<{ sale_id: string }>("SELECT DISTINCT sale_id FROM remix_payouts WHERE error IS NOT NULL OR status = 'waiting'").map((r) => r.sale_id);
  const sales = due();
  if (!sales.length) return { tried: 0, left: 0 };
  const rail = testRail();
  for (const id of sales) await inTurn(id, () => (one<Sale>('SELECT * FROM remix_sales WHERE id = ?', id)!.status === 'paid' ? send(rail, id) : takeBack(rail, id)));
  return { tried: sales.length, left: due().length };
}

const refOf = (v: string | { id: string } | null | undefined) => (typeof v === 'string' ? v : (v?.id ?? null));
/** Applies an event about a remix sale. Undefined when it is about something else. */
export async function applyRemixEvent(rail: StripeRail, event: Stripe.Event): Promise<string | undefined> {
  if (event.type === 'checkout.session.completed') {
    const s = event.data.object, id = s.metadata?.remix_sale, ref = refOf(s.payment_intent);
    if (!id) return undefined;
    if (rail.livemode) return 'remix_sales_are_test_only';
    return s.mode === 'payment' && s.payment_status === 'paid' && ref ? inTurn(id, () => paid(rail, id, ref)) : `checkout_${s.payment_status}`;
  }
  if (event.type !== 'charge.refunded' && event.type !== 'charge.dispute.created' && event.type !== 'charge.dispute.funds_withdrawn' && event.type !== 'charge.dispute.closed') return undefined;
  const object = event.data.object, ref = refOf(object.payment_intent);
  const id = ref && one<Sale>('SELECT * FROM remix_sales WHERE payment_ref = ?', ref)?.id;
  if (!id) return undefined;
  return inTurn(id, async () => {
    if (event.type === 'charge.refunded') {
      const ch = event.data.object;
      // The total so far, so an older event that comes late changes nothing.
      run("UPDATE remix_sales SET back_cents = MAX(back_cents, ?), status = CASE WHEN ? >= price_cents THEN 'refunded' ELSE status END WHERE id = ?", ch.amount_refunded, ch.amount_refunded, id);
      return takeBack(rail, id);
    }
    if (event.type !== 'charge.dispute.closed') {
      // A bank may only ask about a payment first. No money moves then, and it can end there.
      if (event.type === 'charge.dispute.created' && event.data.object.status.startsWith('warning_')) return 'dispute_inquiry';
      if (run("UPDATE remix_sales SET status = 'disputed', back_cents = price_cents WHERE id = ? AND status = 'paid'", id)) return takeBack(rail, id);
      return 'ignored';
    }
    if ((object as Stripe.Dispute).status !== 'won') return `dispute_${(object as Stripe.Dispute).status}`;
    // The money is back. Everyone whose part was taken back is paid once more, in a new round.
    const p = await rail.connect.payment(ref);
    inTransaction(() => {
      if (!run("UPDATE remix_sales SET status = 'paid', back_cents = ?, round = round + 1 WHERE id = ? AND status = 'disputed'", p?.refundedCents ?? 0, id)) return;
      run("UPDATE remix_payouts SET status = 'waiting', transfer_ref = NULL, back_cents = 0, error = NULL WHERE sale_id = ? AND status = 'taken_back'", id);
      run("UPDATE remix_payouts SET error = NULL WHERE sale_id = ? AND status = 'sent'", id); // never taken back, and no longer due
    });
    return send(rail, id);
  });
}
