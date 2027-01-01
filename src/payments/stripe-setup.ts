/**
 * Connecting Stripe from the admin: check a pasted key, then, with the passkey, make the webhook and
 * start taking pledges, with no restart and nothing to set on the host.
 *
 * Two steps on purpose. The key goes only into `checkKey`, which answers what it can do and keeps it
 * sealed under an id; the approval names that id, so a key is never written in an approval, a log
 * line or a page. Whoever controls the key receives the money, so turning one on, changing it or
 * removing it always takes a fresh passkey assertion, which also stands in for the
 * UPFUND_ALLOW_LIVE_STRIPE switch when the key is a live one.
 */
import Stripe from 'stripe';
import { CoreError } from '../core';
import { db, uid } from '../db';
import { isProduction } from '../config';
import { canSeal } from '../github/sealing';
import { webhookTarget } from '../github/app';
import { configuredRails, registerRail, unregisterRail } from '../rails';
import { createStripeRail, isLiveKey } from '../rails/stripe';
import { merchantNameProblem } from '../pledges/config';
import { activate, activeSetup, checkedSetup, contactEmail, forgetActive, keepChecked, merchantName, secretsOf, type SetupRow } from './store';

/** What applyStripeEvent (src/rails/stripe.ts) and remix sales act on; the rest is ignored. */
export const EVENTS: Stripe.WebhookEndpointCreateParams.EnabledEvent[] = [
  'checkout.session.completed',
  'checkout.session.expired',
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'invoice.paid',
  'invoice.voided',
  'charge.dispute.created',
  'charge.dispute.closed',
  'charge.dispute.funds_withdrawn', // remix sales
  'charge.refunded',
];
const API_VERSION = '2025-02-24.acacia'; // the SDK's own, so events and answers have one shape

/** Development and tests can point this at a fake Stripe (UPFUND_STRIPE_API); never where real people are. */
function api() {
  const at = process.env.UPFUND_STRIPE_API?.trim();
  if (!at || isProduction()) return {};
  const u = new URL(at);
  return { api: { host: u.hostname, port: Number(u.port), protocol: u.protocol === 'http:' ? ('http' as const) : ('https' as const) } };
}
const client = (key: string) => new Stripe(key, { maxNetworkRetries: 1, timeout: 15_000, ...api().api });

const fromHost = () => Boolean(process.env.STRIPE_SECRET_KEY?.trim());
const target = () => webhookTarget('stripe');

// ─── What a key can do ────────────────────────────────────────────────────────────────────────

/**
 * Each permission Upfund uses, by the name Stripe's own form gives it, and a request that needs it.
 * The writes name something that doesn't exist, so a key that may write is told "no such customer"
 * and one that may not is refused: nothing is ever made or changed by looking.
 */
const NONE = 'upfundcheck';
const NEEDS: [name: string, level: 'Write' | 'Read', ask: (s: Stripe, live: boolean) => Promise<unknown>][] = [
  ['Customers', 'Write', (s) => s.customers.update(`cus_${NONE}`, { metadata: { check: '1' } })],
  ['Checkout Sessions', 'Write', (s, live) => s.checkout.sessions.expire(`cs_${live ? 'live' : 'test'}_${NONE}`)],
  ['Payment Intents', 'Write', (s) => s.paymentIntents.cancel(`pi_${NONE}`)],
  ['Payment Methods', 'Write', (s) => s.paymentMethods.detach(`pm_${NONE}`)],
  ['Invoices', 'Write', (s) => s.invoices.finalizeInvoice(`in_${NONE}`)],
  ['Setup Intents', 'Read', (s) => s.setupIntents.list({ limit: 1 })],
  ['Webhook Endpoints', 'Write', (s) => s.webhookEndpoints.update(`we_${NONE}`, { metadata: { check: '1' } })],
];
export const PERMISSIONS = NEEDS.map(([name, level]) => ({ name, level }));

const status = (e: unknown) => (e instanceof Stripe.errors.StripeError ? e.statusCode : undefined);
/** The key isn't allowed this: mostly a 403, though some endpoints answer another way. */
const refusedByKey = (e: unknown) => status(e) === 403 || (e instanceof Stripe.errors.StripeError && /does not have (access|the required permissions)/i.test(e.message));
/** Stripe's answer in words the maintainer can act on; never the key, which Stripe masks in its own. */
function refusal(e: unknown): CoreError {
  if (e instanceof CoreError) return e;
  if (status(e) === 401) return new CoreError(400, 'stripe_key_refused', { hint: 'Stripe does not know this key. Copy it again: Stripe shows it in full only once, when it is made.' });
  if (e instanceof Stripe.errors.StripeError && status(e)) return new CoreError(502, 'stripe_said_no', { hint: `Stripe said: ${e.message.slice(0, 300)}` });
  return new CoreError(502, 'stripe_unreachable', { hint: 'Stripe did not answer. Try again in a minute.' });
}

async function can(ask: () => Promise<unknown>) {
  try {
    await ask();
    return true;
  } catch (e) {
    if (refusedByKey(e)) return false;
    if (e instanceof Stripe.errors.StripeError && e.code === 'resource_missing') return true;
    throw e;
  }
}

/** Refuse what could never work, before anything is asked of Stripe. */
function ready() {
  if (fromHost()) throw new CoreError(409, 'stripe_set_by_host', { hint: 'STRIPE_SECRET_KEY is set on this server. Remove it there to use this page.' });
  if (!canSeal()) throw new CoreError(409, 'secret_required', { hint: 'Set UPFUND_SECRET (32 or more random characters) and restart. It locks the key away on this server.' });
  if (!target().public) throw new CoreError(409, 'needs_public_address', { hint: 'Stripe has to reach this server to say a card was saved. Put Upfund online first, or give UPFUND_WEBHOOK_URL a public https address (a tunnel).' });
}

export async function checkKey(raw: string) {
  ready();
  const key = raw.trim();
  if (/^pk[a-z]*_/.test(key)) throw new CoreError(400, 'stripe_key_public', { hint: 'That is the publishable key. Upfund needs the other one, which starts with rk_ or sk_.' });
  if (!/^(sk|rk)[a-z]*_(test|live)_[A-Za-z0-9_]+$/.test(key)) throw new CoreError(400, 'stripe_key_shape', { hint: 'A Stripe key starts with rk_test_, rk_live_, sk_test_ or sk_live_.' });
  const live = isLiveKey(key);
  const s = client(key);
  let permissions: { name: string; level: string; ok: boolean }[];
  let account: Stripe.Account | null;
  try {
    permissions = await Promise.all(NEEDS.map(async ([name, level, ask]) => ({ name, level, ok: await can(() => ask(s, live)) })));
    // Who it belongs to. A key may be kept from reading this; the rest still works.
    account = await s.accounts.retrieve().catch((e) => {
      if (refusedByKey(e)) return null;
      throw e;
    });
  } catch (e) {
    throw refusal(e);
  }
  const accountName = account?.settings?.dashboard?.display_name || account?.business_profile?.name || null;
  const about = { live, account: account?.id ?? null, accountName, fullAccess: /^sk/.test(key), permissions };
  // Stripe is still reviewing the account, or wants something from its owner.
  const waiting = live && account !== null && !account.charges_enabled;
  if (waiting || permissions.some((p) => !p.ok)) return { ...about, ready: false, waiting };
  const id = uid();
  keepChecked({ id, key, account: about.account, accountName, live });
  return { ...about, ready: true, waiting, id };
}

// ─── Turning it on, and off ───────────────────────────────────────────────────────────────────

/** Every pledge and match that isn't finished: its saved card or invoice belongs to one Stripe account. */
const unfinished = () =>
  db
    .prepare(
      `SELECT customer_ref AS ref, livemode FROM pledges WHERE rail = 'stripe' AND status IN ('pending', 'active', 'charging', 'action_required', 'promised', 'invoicing', 'invoiced')
       UNION ALL SELECT customer_ref, livemode FROM match_pools WHERE rail = 'stripe' AND status IN ('pending', 'offered', 'active')`,
    )
    .all() as { ref: string | null; livemode: number }[];

export const setupLabel = (r: Pick<SetupRow, 'account' | 'account_name' | 'livemode'>) => `${r.account_name ? `"${r.account_name}" (${r.account})` : (r.account ?? 'the account this key belongs to')}, ${r.livemode ? 'with REAL money' : 'with test money'}`;

export function checkConnect(i: { id: string; merchant: string; contact?: string }) {
  ready();
  const row = checkedSetup(i.id);
  if (!row) throw new CoreError(404, 'stripe_check_expired', { hint: 'A checked key is kept for an hour. Paste it again.' });
  const long = merchantNameProblem(i.merchant);
  if (long) throw new CoreError(400, 'merchant_name_too_long', { hint: 'Use a shorter name: it has to fit in the terms people agree to.' });
  const other = configuredRails().find((r) => r.name !== 'stripe');
  if (other && other.testMode() === Boolean(row.livemode)) throw new CoreError(409, 'payment_modes_differ', { hint: `PayPal is set to ${other.testMode() ? 'test' : 'real'} money here. Both have to be the same.` });
  return row;
}

export async function connectStripe(i: { id: string; merchant: string; contact?: string }) {
  const row = checkConnect(i);
  const { key } = secretsOf(row);
  const s = client(key);
  const before = activeSetup();
  try {
    // A saved card can only be charged by the account it was saved in: never leave one behind.
    // (They were all saved in one account, so a few say which; a company's promise has no customer yet.)
    const open = unfinished();
    const known = async (ref: string) => {
      try {
        return !(await s.customers.retrieve(ref)).deleted;
      } catch (e) {
        if (e instanceof Stripe.errors.StripeError && e.code === 'resource_missing') return false;
        throw e;
      }
    };
    const refs = open.flatMap((p) => p.ref ?? []).slice(-3);
    if (open.some((p) => Boolean(p.livemode) !== Boolean(row.livemode)) || (await Promise.all(refs.map(known))).includes(false)) {
      throw new CoreError(409, 'live_pledges_other_account', { hint: 'Pledges are still open in another Stripe account. Ship or decline those items first, or paste a key from that account.' });
    }
    const hook = await s.webhookEndpoints.create({ url: target().url, enabled_events: EVENTS, api_version: API_VERSION, description: 'Upfund: made by its Payments page' });
    if (!hook.secret) throw new Error('stripe: the webhook has no secret');
    try {
      activate(row.id, { secrets: { key, webhookSecret: hook.secret }, webhookId: hook.id, webhookUrl: hook.url, merchant: i.merchant.trim() || null, contact: i.contact?.trim() || null });
    } catch (e) {
      await s.webhookEndpoints.del(hook.id).catch(() => {});
      throw e;
    }
  } catch (e) {
    throw refusal(e);
  }
  registerStored();
  if (before) await dropWebhook(before);
  return paymentStatus();
}

/** Best effort: one left behind only gets answers Upfund ignores, and Stripe turns it off in time. */
async function dropWebhook(r: SetupRow) {
  try {
    if (r.webhook_id) await client(secretsOf(r).key).webhookEndpoints.del(r.webhook_id);
  } catch {
    /* the key was revoked, or the webhook is already gone */
  }
}

export function checkDisconnect() {
  const row = activeSetup();
  if (!row) throw new CoreError(404, 'stripe_not_connected');
  const open = unfinished().length;
  if (open) throw new CoreError(409, 'live_pledges_first', { live: open, hint: 'Ship or decline every item with open pledges first: their saved cards belong to this Stripe account.' });
  return row;
}
export async function disconnectStripe() {
  const row = checkDisconnect();
  unregisterRail('stripe');
  forgetActive();
  await dropWebhook(row);
  return paymentStatus();
}

// ─── At start-up, and what the page shows ─────────────────────────────────────────────────────

/** Take pledges with the stored key. False when there is none, or the host's own settings are in charge. */
export function registerStored(): boolean {
  const row = !fromHost() && activeSetup();
  if (!row) return false;
  const { key, webhookSecret } = secretsOf(row);
  registerRail(createStripeRail({ secretKey: key, webhookSecret: webhookSecret ?? '', ...api() }));
  return true;
}

export function paymentStatus() {
  const row = activeSetup();
  const rail = configuredRails().find((r) => r.name === 'stripe');
  const t = target();
  return {
    stripe: {
      on: Boolean(rail),
      /** host: set in the environment. page: set here. fake: development's pretend Stripe. */
      source: fromHost() ? 'host' : row ? 'page' : rail ? 'fake' : null,
      live: rail ? !rail.testMode() : null,
      account: fromHost() ? null : (row?.account ?? null),
      accountName: fromHost() ? null : (row?.account_name ?? null),
      connectedAt: fromHost() ? null : (row?.created_at ?? null),
      /** The address changed since: Stripe still sends to the old one. */
      webhookMoved: Boolean(!fromHost() && row?.webhook_url && row.webhook_url !== t.url),
    },
    paypal: { on: configuredRails().some((r) => r.name === 'paypal') },
    webhookUrl: t.url,
    canConnect: { publicAddress: t.public, secret: canSeal(), host: !fromHost() },
    permissions: PERMISSIONS,
    merchant: merchantName(),
    contact: contactEmail(),
  };
}
