import Stripe from 'stripe';
import { createConnect, type Connect } from './stripe-connect';
import { InvoiceAbandoned, type ChargeResult, type Engine, type PledgeRail } from '../core';

export interface StripeRailConfig {
  secretKey: string;
  webhookSecret: string;
  /** Point the SDK somewhere other than api.stripe.com (the dev fake). Never in production. */
  api?: { host: string; port: number; protocol: 'http' | 'https' };
  label?: string;
}

export interface StripeRail extends PledgeRail {
  label: string;
  /** Checks the Stripe-Signature header against the raw body; throws if it doesn't match. */
  verifyEvent(rawBody: Buffer | string, signature: string): Stripe.Event;
  retrieveSetupIntent(id: string): Promise<Stripe.SetupIntent>;
  /** Through the SDK's pinned API version (webhook payloads follow the endpoint's). */
  retrieveInvoice(id: string): Promise<Stripe.Invoice & { payment_intent?: string | { id: string } | null }>;
  /** Events whose livemode differs are ignored. */
  livemode: boolean;
  /** Paying creators their part of a remix sale (src/remixes). */
  connect: Connect;
}

/**
 * The first object in a list that matches, reading every page: a sponsor's matches share one customer,
 * so the one looked for may be older than the first page. (Lists are consistent; search lags.)
 */
async function firstOf<T>(list: AsyncIterable<T>, matches: (x: T) => boolean): Promise<T | undefined> {
  for await (const x of list) if (matches(x)) return x;
  return undefined;
}

/** What Checkout may save. The maintainer turns each on or off in Stripe's own settings. */
const SAVABLE = ['card', 'cashapp', 'amazon_pay'] as const;

export const isLiveKey = (key: string) => /^(sk|rk)[a-z]*_live_/.test(key);

export function createStripeRail(cfg: StripeRailConfig): StripeRail {
  const stripe = new Stripe(cfg.secretKey, { maxNetworkRetries: 2, ...(cfg.api ?? {}) });
  const key = (pledgeId: string, action: string) => ({ idempotencyKey: `upfund-pledge-${pledgeId}-${action}` });
  const live = isLiveKey(cfg.secretKey);

  return {
    name: 'stripe',
    label: cfg.label ?? (live ? 'stripe (LIVE)' : 'stripe (test mode)'),
    livemode: live,
    connect: createConnect(stripe),
    configured: () => Boolean(cfg.secretKey && cfg.webhookSecret),
    testMode: () => !live,
    verifyEvent: (rawBody, signature) => stripe.webhooks.constructEvent(rawBody, signature, cfg.webhookSecret),
    retrieveSetupIntent: (id) => stripe.setupIntents.retrieve(id),
    retrieveInvoice: (id) => stripe.invoices.retrieve(id),

    save: {
      async start(p) {
        const customer = await stripe.customers.create({ metadata: { pledge_id: p.pledgeId }, description: 'upfund pledger' }, key(p.pledgeId, 'customer'));
        const open = (methods: (typeof SAVABLE)[number][]) => stripe.checkout.sessions.create(
          {
            mode: 'setup',
            currency: 'usd',
            payment_method_types: methods,
            customer: customer.id,
            success_url: p.successUrl,
            cancel_url: p.cancelUrl,
            expires_at: Math.floor(Date.now() / 1000) + 31 * 60, // Stripe's minimum: an abandoned tab frees the pledge
            metadata: { pledge_id: p.pledgeId },
            setup_intent_data: { metadata: { pledge_id: p.pledgeId }, description: `Pledge (charged only if it ships): ${p.featureTitle}`.slice(0, 200) },
            custom_text: { submit: { message: p.consentText.slice(0, 1200) } },
          },
          key(p.pledgeId, methods.length > 1 ? `setup-${methods.join('-')}` : 'setup'),
        );
        // Stripe refuses the whole page if one method is off for the account: leave that one out.
        let methods = p.cardOnly ? [SAVABLE[0]] : [...SAVABLE];
        let session: Stripe.Checkout.Session | null = null;
        while (!session) {
          try {
            session = await open(methods);
          } catch (e) {
            const refused = e instanceof Stripe.errors.StripeInvalidRequestError && String(e.param ?? '').startsWith('payment_method_types');
            if (!refused || methods.length === 1) throw e;
            const named = methods.filter((m) => m !== 'card' && !(e as Error).message.includes(`"${m}"`));
            methods = named.length + 1 < methods.length ? ['card', ...named] : ['card'];
          }
        }
        if (!session.url) throw new Error('stripe: checkout session has no url');
        return { url: session.url, checkoutRef: session.id, customerRef: customer.id };
      },
      async abandon(checkoutRef) {
        await stripe.checkout.sessions.expire(checkoutRef).catch(() => {}); // already complete or expired
      },
    },

    collect: {
      async charge(p): Promise<ChargeResult> {
        // Adopt a charge that already exists for this pledge instead of making a second one.
        if (p.customerRef) {
          const mine = await firstOf(stripe.paymentIntents.list({ customer: p.customerRef, limit: 100 }), (x) => x.metadata?.pledge_id === p.pledgeId && x.status !== 'canceled');
          if (mine?.status === 'succeeded' || mine?.status === 'processing') return { ok: true, paymentRef: mine.id, settled: mine.status === 'succeeded' };
          if (mine) return { ok: false, code: mine.last_payment_error?.code ?? `status_${mine.status}`, paymentRef: mine.id };
        }
        try {
          const pi = await stripe.paymentIntents.create(
            {
              amount: p.amountCents,
              currency: 'usd',
              customer: p.customerRef ?? undefined,
              payment_method: p.paymentMethodRef,
              off_session: true,
              confirm: true,
              description: p.description,
              ...(p.email ? { receipt_email: p.email } : {}),
              metadata: { pledge_id: p.pledgeId },
            },
            key(p.pledgeId, 'charge'),
          );
          if (pi.status === 'succeeded' || pi.status === 'processing') return { ok: true, paymentRef: pi.id, settled: pi.status === 'succeeded' };
          return { ok: false, code: `status_${pi.status}`, paymentRef: pi.id };
        } catch (e) {
          // A declined card or 3-D Secure: the pledger has to act. A request Stripe will never accept
          // (a detached method, a deleted customer) is final too. Anything else is thrown: retryable.
          if (e instanceof Stripe.errors.StripeCardError) {
            return { ok: false, code: e.code ?? 'card_error', paymentRef: (e.raw as { payment_intent?: { id?: string } })?.payment_intent?.id ?? null };
          }
          if (e instanceof Stripe.errors.StripeInvalidRequestError) return { ok: false, code: e.code ?? 'invalid_request', paymentRef: null };
          throw e;
        }
      },

      async payLink(p) {
        if (!p.customerRef) throw new Error('stripe: pay link needs the customer');
        const mine = await firstOf(stripe.invoices.list({ customer: p.customerRef, limit: 100 }), (x) => x.metadata?.pledge_id === p.pledgeId && (x.status === 'open' || x.status === 'paid'));
        if (mine?.id && mine.hosted_invoice_url) return { url: mine.hosted_invoice_url, ref: mine.id };
        const invoice = await stripe.invoices.create(
          {
            customer: p.customerRef,
            currency: 'usd',
            collection_method: 'send_invoice',
            days_until_due: p.daysUntilDue,
            auto_advance: false,
            pending_invoice_items_behavior: 'exclude',
            description: p.description,
            metadata: { pledge_id: p.pledgeId },
          },
          key(p.pledgeId, 'paylink-invoice'),
        );
        const id = invoice.id!;
        await stripe.invoiceItems.create({ customer: p.customerRef, invoice: id, amount: p.amountCents, currency: 'usd', description: p.description }, key(p.pledgeId, 'paylink-item'));
        let inv = await stripe.invoices.retrieve(id);
        if (inv.status === 'draft') inv = await stripe.invoices.finalizeInvoice(id);
        inv = await stripe.invoices.sendInvoice(id).catch(() => inv); // best effort; the link works regardless
        if (!inv.hosted_invoice_url) throw new Error('stripe: invoice has no hosted url');
        return { url: inv.hosted_invoice_url, ref: id };
      },

      async status(ref) {
        if (!ref.startsWith('pi_')) return 'unknown';
        const { status } = await stripe.paymentIntents.retrieve(ref);
        if (status === 'succeeded') return 'succeeded';
        if (status === 'processing') return 'pending';
        return status === 'requires_payment_method' || status === 'canceled' ? 'failed' : 'unknown';
      },

      async payLinkStatus(ref) {
        const inv = (await stripe.invoices.retrieve(ref)) as Stripe.Invoice & { payment_intent?: string | { id: string } | null };
        return inv.status === 'paid' ? { paid: true, paymentRef: idOf(inv.payment_intent) } : { paid: false };
      },

      async withdrawPayLink(ref) {
        // A draft can only be deleted; a finalized invoice can only be voided. Already void or deleted: done.
        let inv: Stripe.Invoice;
        try {
          inv = await stripe.invoices.retrieve(ref);
        } catch (e) {
          if (e instanceof Stripe.errors.StripeInvalidRequestError && e.code === 'resource_missing') return;
          throw e;
        }
        if (inv.status === 'void') return;
        if (inv.status === 'draft') await stripe.invoices.del(ref);
        else await stripe.invoices.voidInvoice(ref);
      },

      async invoice(p) {
        const b = p.billing;
        const warnings: string[] = [];
        type Inv = Stripe.Invoice & { id: string; payment_intent?: string | { id: string } | null };
        const r = p.remember;
        const paidResult = (inv: Inv, customerRef: string) => ({ url: inv.hosted_invoice_url ?? '', ref: inv.id, customerRef, paid: { paymentRef: idOf(inv.payment_intent) } });
        // 1. Resume the invoice an earlier attempt recorded (retrieve is consistent). Already paid: say so.
        let inv: Inv | null = null;
        if (p.invoiceRef) {
          try {
            inv = (await stripe.invoices.retrieve(p.invoiceRef)) as Inv;
          } catch (e) {
            // Gone (a draft deleted): say so, so the engine forgets it rather than resume a dead id.
            if (e instanceof Stripe.errors.StripeInvalidRequestError && e.code === 'resource_missing') return { url: '', ref: p.invoiceRef, customerRef: p.customerRef ?? '', missing: true };
            throw e;
          }
        }
        let customerRef = inv ? idOf(inv.customer) : p.customerRef;
        // Voided (in the dashboard; its webhook may be lost): the promise ends unpaid, never a new invoice.
        if (inv?.status === 'void') return { url: '', ref: inv.id, customerRef: customerRef!, voided: true };
        // 2. Nothing recorded on a retry: an attempt may have stopped after Stripe made an invoice and
        //    before it was recorded, and Stripe forgets idempotency keys after ~24 hours. Search by the
        //    pledge id survives that, but lags ("Under normal operating conditions, data is
        //    searchable in less than a minute") and "isn't available to businesses in India". If it
        //    fails: go on only while the keys still protect (safeWithoutSearch); else stop, retryable.
        if (!inv && !customerRef && !p.safeWithoutSearch) {
          try {
            const found = await stripe.invoices.search({ query: `metadata['pledge_id']:'${p.pledgeId.replace(/[^\w-]/g, '')}'`, limit: 10 });
            inv = (found.data.find((x) => x.status !== 'void') as Inv | undefined) ?? null;
          } catch (e) {
            throw new Error(`stripe: search unavailable, and an earlier attempt's invoice can't be ruled out (${String((e as Error).message ?? e).slice(0, 120)})`);
          }
          if (inv) customerRef = idOf(inv.customer);
        }
        if (inv?.status === 'paid') {
          if (!r.invoice(inv.id)) throw new InvoiceAbandoned(null);
          return paidResult(inv, customerRef!);
        }
        // 3. The customer, carrying the billing details. A tax ID Stripe refuses (tax_id_invalid)
        //    doesn't block the invoice: it goes out without it, and the maintainer is told.
        if (!customerRef) {
          if (!r.still()) throw new InvoiceAbandoned(null);
          const base = { name: b.name.slice(0, 256), email: b.email.slice(0, 512), ...(b.address ? { address: b.address } : {}), description: 'upfund company pledge', metadata: { pledge_id: p.pledgeId } };
          try {
            customerRef = (
              await stripe.customers.create(
                { ...base, ...(b.taxId ? { tax_id_data: [{ type: b.taxId.type as Stripe.CustomerCreateParams.TaxIdDatum.Type, value: b.taxId.value }] } : {}) },
                key(p.pledgeId, `company-customer-r${b.revision}`),
              )
            ).id;
          } catch (e) {
            const taxRefused = b.taxId && e instanceof Stripe.errors.StripeInvalidRequestError && (e.code === 'tax_id_invalid' || String(e.param ?? '').startsWith('tax_id_data'));
            if (!taxRefused) throw e;
            customerRef = (await stripe.customers.create(base, key(p.pledgeId, `company-customer-r${b.revision}-notax`))).id;
            warnings.push('tax_id_rejected');
          }
        }
        if (!r.customer(customerRef)) throw new InvoiceAbandoned(null);
        // 4. The invoice already made for this customer, else a new draft.
        if (!inv) {
          inv = ((await firstOf(stripe.invoices.list({ customer: customerRef, limit: 100 }), (x) => x.metadata?.pledge_id === p.pledgeId && x.status !== 'void')) as Inv | undefined) ?? null;
          if (inv?.status === 'paid') {
            if (!r.invoice(inv.id)) throw new InvoiceAbandoned(null);
            return paidResult(inv, customerRef);
          }
        }
        if (!inv) {
          if (!r.still()) throw new InvoiceAbandoned(null);
          // Custom fields: at most four, a name up to 40 characters and a value up to 140.
          const fields = [...(b.poNumber ? [{ name: 'PO number', value: b.poNumber.slice(0, 140) }] : []), ...(b.reference ? [{ name: 'Reference', value: b.reference.slice(0, 140) }] : [])];
          inv = (await stripe.invoices.create(
            {
              customer: customerRef,
              currency: 'usd',
              collection_method: 'send_invoice',
              days_until_due: p.daysUntilDue,
              auto_advance: false,
              pending_invoice_items_behavior: 'exclude',
              description: p.description,
              ...(fields.length ? { custom_fields: fields } : {}),
              metadata: { pledge_id: p.pledgeId, upfund_kind: 'company' },
            },
            key(p.pledgeId, `company-invoice-r${b.revision}`),
          )) as Inv;
        }
        const id = inv.id;
        // Recorded before it is finalized or sent; each outside step first checks the claim is still ours.
        if (!r.invoice(id)) throw new InvoiceAbandoned(id);
        if (inv.status === 'draft') {
          if (!inv.amount_due) await stripe.invoiceItems.create({ customer: customerRef, invoice: id, amount: p.amountCents, currency: 'usd', description: p.description.slice(0, 500) }, key(p.pledgeId, `company-item-r${b.revision}`));
          if (!r.still()) throw new InvoiceAbandoned(id);
          inv = (await stripe.invoices.finalizeInvoice(id)) as Inv;
        }
        if (!r.still()) throw new InvoiceAbandoned(id);
        // Best effort; the hosted link works regardless. Keyed, so an attempt resumed after this step
        // (within the ~24 hours Stripe keeps keys) doesn't email the company a second time.
        inv = ((await stripe.invoices.sendInvoice(id, {}, key(p.pledgeId, `company-send-${id}-r${b.revision}`)).catch(() => inv)) as Inv) ?? inv;
        if (!inv.hosted_invoice_url) throw new Error('stripe: invoice has no hosted url');
        return { url: inv.hosted_invoice_url, ref: id, customerRef, ...(warnings.length ? { warnings } : {}) };
      },

      async findInvoices(pledgeId) {
        const found = await stripe.invoices.search({ query: `metadata['pledge_id']:'${pledgeId.replace(/[^\w-]/g, '')}'`, limit: 20 });
        return found.data.map((x) => ({ ref: x.id!, status: (x.status ?? 'draft') as 'draft' | 'open' | 'paid' | 'void' | 'uncollectible' }));
      },
    },

    async release({ paymentMethodRef }) {
      await stripe.paymentMethods.detach(paymentMethodRef);
    },
  };
}

const idOf = (v: string | { id: string } | null | undefined): string | null => (typeof v === 'string' ? v : (v?.id ?? null));

/**
 * Apply one VERIFIED Stripe event (signature and replay checks happen in the route). Every engine
 * step is compare-and-set, so applying an event twice changes nothing.
 */
export async function applyStripeEvent(engine: Engine, rail: StripeRail, event: Stripe.Event): Promise<string> {
  const pledgeId = (event.data.object as { metadata?: Stripe.Metadata | null }).metadata?.pledge_id;
  switch (event.type) {
    case 'checkout.session.completed': {
      const s = event.data.object;
      const setupId = idOf(s.setup_intent);
      if (s.mode !== 'setup' || !pledgeId || !setupId) return 'not_a_pledge';
      const si = await rail.retrieveSetupIntent(setupId); // the saved PaymentMethod is on the SetupIntent
      const pm = idOf(si.payment_method);
      if (si.status !== 'succeeded' || !pm) return `setup_${si.status}`;
      const customerRef = idOf(s.customer) ?? idOf(si.customer);
      return engine.onSetupSaved({ rail: 'stripe', pledgeId, checkoutRef: s.id, customerRef, setupRef: si.id, paymentMethodRef: pm, email: s.customer_details?.email ?? null });
    }
    case 'checkout.session.expired':
      if (event.data.object.mode !== 'setup' || !pledgeId) return 'not_a_pledge';
      return engine.onSetupAbandoned({ rail: 'stripe', pledgeId }) ? 'canceled' : 'ignored';
    case 'payment_intent.succeeded':
      if (!pledgeId) return 'not_a_pledge';
      return (await engine.onChargeSucceeded({ rail: 'stripe', pledgeId, paymentRef: event.data.object.id })) ? 'collected' : 'ignored';
    case 'payment_intent.payment_failed': {
      const pi = event.data.object;
      if (!pledgeId) return 'not_a_pledge';
      const code = pi.last_payment_error?.code ?? 'payment_failed';
      return (await engine.onChargeFailed({ rail: 'stripe', pledgeId, paymentRef: pi.id, code })) ? 'action_required' : 'ignored';
    }
    case 'invoice.paid': {
      const invId = event.data.object.id;
      if (!pledgeId || !invId) return 'not_a_pledge';
      const inv = await rail.retrieveInvoice(invId); // newer payloads dropped invoice.payment_intent
      if (inv.status !== 'paid') return `invoice_${inv.status}`;
      return (await engine.onPayLinkPaid({ rail: 'stripe', pledgeId, payLinkRef: invId, paymentRef: idOf(inv.payment_intent) })) ? 'collected' : 'ignored';
    }
    case 'invoice.voided': {
      // A company's invoice voided in the maintainer's dashboard. (A pay link Upfund withdrew itself
      // is already closed, so this changes nothing for it.)
      const invId = event.data.object.id;
      if (!pledgeId || !invId) return 'not_a_pledge';
      return engine.onInvoiceVoided({ rail: 'stripe', pledgeId, invoiceRef: invId }) ? 'unpaid' : 'ignored';
    }
    case 'charge.dispute.created':
    case 'charge.dispute.closed': {
      const d = event.data.object;
      const ref = idOf(d.payment_intent);
      if (event.type === 'charge.dispute.closed' && d.status !== 'won') return `dispute_${d.status}`;
      const kind = event.type === 'charge.dispute.created' ? 'disputed' : 'dispute_won';
      return ref && engine.onPaymentReversed({ rail: 'stripe', paymentRef: ref, kind }) ? (kind === 'disputed' ? 'disputed' : 'collected') : 'ignored';
    }
    case 'charge.refunded': {
      const ch = event.data.object;
      const ref = idOf(ch.payment_intent);
      if (!ref) return 'not_a_pledge';
      if (!ch.refunded) return engine.onPartialRefund({ rail: 'stripe', paymentRef: ref, refundedCents: ch.amount_refunded }) ? 'partially_refunded' : 'ignored';
      return engine.onPaymentReversed({ rail: 'stripe', paymentRef: ref, kind: 'refunded' }) ? 'refunded' : 'ignored';
    }
    default:
      return 'unhandled_type';
  }
}
