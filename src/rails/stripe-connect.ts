/**
 * Stripe Connect, as far as a remix sale needs it: one payment, then a transfer to each creator
 * ("separate charges and transfers", docs.stripe.com/connect/separate-charges-and-transfers).
 *   - The buyer pays this deployment's own Stripe account, which also pays Stripe's fee.
 *   - Each transfer names the charge it comes from (`source_transaction`), so it can't fail for want
 *     of a balance and can't be more than was paid.
 *   - "Refunding a charge has no impact on any associated transfers": the caller reverses them.
 *   - Creators are v2 accounts that can only receive (`recipient`). Stripe asks them who they are and
 *     where their money goes, on its own page; Upfund never sees it.
 */
import Stripe from 'stripe';

/** Accounts v2 came out of preview in this version. The SDK here pins an older one for v1 calls. */
const V2 = { apiVersion: '2025-12-15.clover' };
type Account = { id: string; configuration?: { recipient?: { capabilities?: { stripe_balance?: { stripe_transfers?: { status?: string } } } } } };

export interface Connect {
  createPayee(p: { payeeId: string; name: string; email: string; country: string }): Promise<string>;
  /** Stripe's own page. The link works once, for a few minutes. */
  onboardingUrl(p: { account: string; returnUrl: string; refreshUrl: string }): Promise<string>;
  /** Can it be sent money now? */
  payeeReady(account: string): Promise<boolean>;
  checkout(p: { saleId: string; title: string; cents: number; successUrl: string; cancelUrl: string; note: string }): Promise<{ id: string; url: string }>;
  /** What was paid and what Stripe kept. Null while Stripe has not settled the numbers yet. */
  payment(paymentRef: string): Promise<{ chargeRef: string; cents: number; feeCents: number; refundedCents: number } | null>;
  transfer(p: { key: string; saleId: string; chargeRef: string; account: string; cents: number; description: string }): Promise<string>;
  /** A transfer an earlier try made, if it did: the answer may have been lost on the way. */
  findTransfer(p: { key: string; saleId: string }): Promise<string | undefined>;
  /** Takes back up to a total of `cents` of a transfer, counting what was taken back before. */
  takeBack(p: { key: string; transferRef: string; cents: number }): Promise<void>;
}

export function createConnect(stripe: Stripe): Connect {
  const once = (key: string) => ({ idempotencyKey: `upfund-remix-${key}` });
  // Stripe answers the same again for a day to a key it has refused, even once the trouble is solved.
  // So a try after a refusal gets a new key. That can't pay twice: what was done is looked up first.
  const refusals = new Map<string, number>();
  async function move<T>(key: string, go: (o: { idempotencyKey: string }) => Promise<T>): Promise<T> {
    const n = refusals.get(key) ?? 0;
    try {
      return await go(once(n ? `${key}-again${n}` : key));
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode ?? 0;
      if (code >= 400 && code < 500) refusals.set(key, n + 1);
      throw e;
    }
  }
  async function findTransfer(p: { key: string; saleId: string }) {
    for await (const t of stripe.transfers.list({ transfer_group: `remix_${p.saleId}`, limit: 100 })) if (t.metadata?.key === p.key) return t.id;
    return undefined;
  }
  const account = (a: unknown) => (a as Account).configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status === 'active';
  return {
    async createPayee(p) {
      const a = await stripe.rawRequest(
        'POST',
        '/v2/core/accounts',
        {
          contact_email: p.email,
          display_name: p.name,
          dashboard: 'express',
          identity: { country: p.country },
          defaults: { responsibilities: { fees_collector: 'application', losses_collector: 'application' } },
          configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
          metadata: { payee_id: p.payeeId },
        },
        { ...V2, ...once(`payee-${p.payeeId}`) },
      );
      return (a as unknown as Account).id;
    },
    async onboardingUrl(p) {
      const link = await stripe.rawRequest(
        'POST',
        '/v2/core/account_links',
        { account: p.account, use_case: { type: 'account_onboarding', account_onboarding: { configurations: ['recipient'], refresh_url: p.refreshUrl, return_url: p.returnUrl } } },
        V2,
      );
      return (link as unknown as { url: string }).url;
    },
    payeeReady: async (id) => account(await stripe.rawRequest('GET', `/v2/core/accounts/${encodeURIComponent(id)}?include=configuration.recipient`, undefined, V2)),

    async checkout(p) {
      const s = await stripe.checkout.sessions.create(
        {
          mode: 'payment',
          // A card says at once whether it was paid. Slower ways to pay can fail after the money was passed on.
          payment_method_types: ['card'],
          line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: p.cents, product_data: { name: p.title.slice(0, 200) } } }],
          success_url: p.successUrl,
          cancel_url: p.cancelUrl,
          metadata: { remix_sale: p.saleId },
          // `automatic` has Stripe settle its fee at once, and the split needs to know the fee.
          payment_intent_data: { capture_method: 'automatic',  metadata: { remix_sale: p.saleId }, transfer_group: `remix_${p.saleId}` },
          custom_text: { submit: { message: p.note.slice(0, 1200) } },
        },
        once(`checkout-${p.saleId}`),
      );
      if (!s.url) throw new Error('stripe: checkout session has no url');
      return { id: s.id, url: s.url };
    },
    async payment(ref) {
      const pi = await stripe.paymentIntents.retrieve(ref, { expand: ['latest_charge.balance_transaction'] });
      const ch = pi.latest_charge as Stripe.Charge | null;
      const bt = ch?.balance_transaction as Stripe.BalanceTransaction | null | undefined;
      if (pi.status !== 'succeeded' || !ch || !bt || typeof bt === 'string') return null;
      return { chargeRef: ch.id, cents: ch.amount, feeCents: bt.fee, refundedCents: ch.amount_refunded };
    },
    async transfer(p) {
      // Stripe forgets idempotency keys after a day, so look first for one an earlier try made.
      const made = await findTransfer(p);
      if (made) return made;
      const t = await move(`transfer-${p.key}`, (o) => stripe.transfers.create(
        { amount: p.cents, currency: 'usd', destination: p.account, source_transaction: p.chargeRef, transfer_group: `remix_${p.saleId}`, description: p.description.slice(0, 200), metadata: { key: p.key } },
        o,
      ));
      return t.id;
    },
    findTransfer,
    async takeBack(p) {
      const t = await stripe.transfers.retrieve(p.transferRef);
      const more = Math.min(p.cents, t.amount) - t.amount_reversed;
      if (more > 0) await move(`back-${p.key}-${t.amount_reversed + more}`, (o) => stripe.transfers.createReversal(p.transferRef, { amount: more }, o));
    },
  };
}
