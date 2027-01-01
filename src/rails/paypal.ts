/**
 * PayPal as a pledge rail, on PayPal's vault (Payment Method Tokens v3), so an account can be saved
 * now and charged later with nobody present. Written against PayPal's published OpenAPI specs and
 * exercised against a local fake, NOT yet against PayPal's sandbox.
 *   save     a setup token (MERCHANT, DEFERRED) → the payer approves on PayPal → we turn it into a
 *            payment token, server to server. PayPal sends no webhook for the approval, so the
 *            return page and the sweep ask PayPal (`save.confirm`); the browser proves nothing.
 *   collect  an order paid from the vault, merchant-initiated. Idempotent twice: PayPal-Request-Id
 *            per pledge, and invoice_id "upfund-<pledge>" (PayPal refuses a second payment on one
 *            invoice id by default). The pay link is a PayPal invoice, emailed by PayPal.
 *   release  delete the payment token.
 * Only fetch is used, so this runs anywhere.
 */
import type { ChargeResult, Engine, PledgeRail } from '../core';

export interface PaypalRailConfig {
  clientId: string;
  secret: string;
  /** The id PayPal shows for the webhook you registered (needed to verify every webhook). */
  webhookId: string;
  env: 'sandbox' | 'live';
  /** Override the API origin (the local fake in tests). */
  apiBase?: string;
  /** Shown to the payer on PayPal's approval page. */
  brandName?: string;
}

export type PaypalWebhookHeaders = Partial<Record<'paypal-auth-algo' | 'paypal-cert-url' | 'paypal-transmission-id' | 'paypal-transmission-sig' | 'paypal-transmission-time', string>>;

export interface PaypalRail extends PledgeRail {
  label: string;
  /** Ask PayPal whether a webhook is genuine. Takes the body exactly as received (not re-serialised). */
  verifyWebhook(headers: PaypalWebhookHeaders, rawBody: string): Promise<boolean>;
}

type Json = Record<string, unknown>;

class PaypalHttpError extends Error {
  constructor(
    public status: number,
    public body: { name?: string; details?: { issue?: string }[] },
  ) {
    super(`paypal ${status} ${body.name ?? ''} ${body.details?.[0]?.issue ?? ''}`.trim());
  }
  get issue() {
    return this.body.details?.[0]?.issue ?? this.body.name ?? `http_${this.status}`;
  }
}

const money = (cents: number) => ({ currency_code: 'USD', value: (cents / 100).toFixed(2) });
const CAPTURE_STATUS: Record<string, 'succeeded' | 'pending' | 'failed' | 'refunded' | 'partially_refunded'> = {
  COMPLETED: 'succeeded',
  PENDING: 'pending',
  DECLINED: 'failed',
  FAILED: 'failed',
  REFUNDED: 'refunded',
  PARTIALLY_REFUNDED: 'partially_refunded',
};

export function createPaypalRail(cfg: PaypalRailConfig): PaypalRail {
  const base = cfg.apiBase ?? (cfg.env === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com');
  let cached: { token: string; until: number } | null = null;

  async function token(): Promise<string> {
    if (cached && cached.until - Date.now() > 60_000) return cached.token;
    const res = await fetch(`${base}/v1/oauth2/token`, {
      method: 'POST',
      headers: { authorization: `Basic ${btoa(`${cfg.clientId}:${cfg.secret}`)}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
    });
    if (!res.ok) throw new Error(`paypal auth failed: ${res.status}`);
    const j = (await res.json()) as { access_token: string; expires_in?: number };
    cached = { token: j.access_token, until: Date.now() + (Number(j.expires_in) || 0) * 1000 };
    return j.access_token;
  }

  async function call<T = Json>(method: string, path: string, body?: unknown, requestId?: string): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await token()}`,
        'content-type': 'application/json',
        prefer: 'return=representation',
        ...(requestId ? { 'paypal-request-id': requestId } : {}),
      },
      body: typeof body === 'string' || body === undefined ? body : JSON.stringify(body),
    });
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : {};
    if (!res.ok) throw new PaypalHttpError(res.status, parsed);
    return parsed as T;
  }
  const rid = (pledgeId: string, action: string) => `upfund-pledge-${pledgeId}-${action}`;

  return {
    name: 'paypal',
    label: cfg.env === 'live' ? 'paypal (LIVE)' : 'paypal (sandbox)',
    configured: () => Boolean(cfg.clientId && cfg.secret && cfg.webhookId),
    testMode: () => cfg.env !== 'live',

    async verifyWebhook(h, rawBody) {
      if (!h['paypal-transmission-id'] || !h['paypal-transmission-sig'] || !h['paypal-cert-url']) return false;
      // Splice the original bytes in: JSON.parse → stringify could change escaping and fail the check.
      const fields = JSON.stringify({
        auth_algo: h['paypal-auth-algo'],
        cert_url: h['paypal-cert-url'],
        transmission_id: h['paypal-transmission-id'],
        transmission_sig: h['paypal-transmission-sig'],
        transmission_time: h['paypal-transmission-time'],
        webhook_id: cfg.webhookId,
      });
      const r = await call<{ verification_status?: string }>('POST', '/v1/notifications/verify-webhook-signature', `${fields.slice(0, -1)},"webhook_event":${rawBody}}`);
      return r.verification_status === 'SUCCESS';
    },

    save: {
      async start(p) {
        // PayPal shows `description` on its approval page (≤128 chars); the full consent is ours.
        const description = `Pledge ${money(p.amountCents).value} USD, charged once only if "${p.featureTitle}" ships`.slice(0, 128);
        const context = { return_url: p.successUrl, cancel_url: p.cancelUrl, shipping_preference: 'NO_SHIPPING', vault_instruction: 'ON_CREATE_PAYMENT_TOKENS' };
        // Each pledge is its own customer with its own token: one shared per payer would be deleted for
        // all of that person's pledges when the first is released.
        const paypal = { description, usage_pattern: 'DEFERRED', usage_type: 'MERCHANT', customer_type: 'CONSUMER', permit_multiple_payment_tokens: true };
        const r = await call<{ id: string; customer?: { id?: string }; links?: { rel: string; href: string }[] }>(
          'POST',
          '/v3/vault/setup-tokens',
          {
            customer: { merchant_customer_id: p.pledgeId },
            payment_source: { paypal: { ...paypal, experience_context: { ...context, ...(cfg.brandName ? { brand_name: cfg.brandName.slice(0, 127) } : {}) } } },
          },
          rid(p.pledgeId, 'setup'),
        );
        const approve = r.links?.find((l) => l.rel === 'approve')?.href;
        if (!approve) throw new Error('paypal: setup token has no approve link');
        return { url: approve, checkoutRef: r.id, customerRef: r.customer?.id };
      },

      async confirm({ pledgeId, checkoutRef }) {
        const st = await call<{ status?: string }>('GET', `/v3/vault/setup-tokens/${encodeURIComponent(checkoutRef)}`).catch((e) => {
          if (e instanceof PaypalHttpError && e.status === 404) return null;
          throw e;
        });
        if (!st) return 'gone';
        if (!['APPROVED', 'VAULTED', 'TOKENIZED'].includes(String(st.status))) return 'pending';
        // Same request id every time: PayPal returns the same payment token, never a second one.
        const pt = await call<{ id: string; customer?: { id?: string }; payment_source?: { paypal?: { email_address?: string } } }>(
          'POST',
          '/v3/vault/payment-tokens',
          { payment_source: { token: { id: checkoutRef, type: 'SETUP_TOKEN' } } },
          rid(pledgeId, 'token'),
        );
        return { checkoutRef, customerRef: pt.customer?.id ?? null, setupRef: checkoutRef, paymentMethodRef: pt.id, email: pt.payment_source?.paypal?.email_address ?? null };
      },
    },

    collect: {
      async charge(p): Promise<ChargeResult> {
        try {
          const order = await call<{ id: string; status?: string; purchase_units?: { payments?: { captures?: { id: string; status?: string }[] } }[] }>(
            'POST',
            '/v2/checkout/orders',
            {
              intent: 'CAPTURE',
              purchase_units: [{ reference_id: 'pledge', custom_id: p.pledgeId, invoice_id: `upfund-${p.pledgeId}`, description: p.description.slice(0, 127), amount: money(p.amountCents) }],
              payment_source: {
                paypal: { vault_id: p.paymentMethodRef, stored_credential: { payment_initiator: 'MERCHANT', usage_pattern: 'DEFERRED', usage: 'SUBSEQUENT' } },
              },
            },
            rid(p.pledgeId, 'charge'),
          );
          const capture = order.purchase_units?.[0]?.payments?.captures?.[0];
          if (capture?.status === 'COMPLETED' || capture?.status === 'PENDING') return { ok: true, paymentRef: capture.id, settled: capture.status === 'COMPLETED' };
          return { ok: false, code: `capture_${(capture?.status ?? order.status ?? 'unknown').toLowerCase()}`, paymentRef: capture?.id ?? order.id };
        } catch (e) {
          if (!(e instanceof PaypalHttpError) || e.status >= 500 || e.status === 429) throw e; // retryable
          // PayPal already took a payment for this invoice id: it's charged. Its capture webhook
          // (keyed by custom_id) confirms it; until then the pledge stays "charging".
          if (e.issue === 'DUPLICATE_INVOICE_ID') return { ok: true, paymentRef: `paypal-invoice:upfund-${p.pledgeId}`, settled: false };
          return { ok: false, code: e.issue.toLowerCase(), paymentRef: null }; // declined / needs the payer / invalid: final
        }
      },

      async payLink(p) {
        if (!p.email) throw new Error('paypal: a pay link needs the payer email');
        // Adopt an invoice already made for this pledge (an interrupted earlier attempt).
        const found = await call<{ items?: { id: string; status?: string }[] }>('POST', '/v2/invoicing/search-invoices?page=1&page_size=10', { reference: p.pledgeId });
        let inv = found.items?.find((i) => i.status !== 'CANCELLED');
        if (!inv) {
          const due = new Date(Date.now() + p.daysUntilDue * 86_400_000).toISOString().slice(0, 10);
          inv = await call<{ id: string; status?: string }>(
            'POST',
            '/v2/invoicing/invoices',
            {
              detail: { currency_code: 'USD', reference: p.pledgeId, note: p.description.slice(0, 4000), payment_term: { due_date: due } },
              primary_recipients: [{ billing_info: { email_address: p.email } }],
              items: [{ name: 'Pledge (feature shipped)', quantity: '1', unit_amount: money(p.amountCents) }],
              configuration: { allow_tip: false },
            },
            rid(p.pledgeId, 'paylink'),
          );
          inv.status ??= 'DRAFT';
        }
        if (inv.status === 'DRAFT') {
          await call('POST', `/v2/invoicing/invoices/${inv.id}/send`, { send_to_recipient: true, send_to_invoicer: false }, rid(p.pledgeId, 'paylink-send'));
        }
        const full = await call<{ detail?: { metadata?: { recipient_view_url?: string } } }>('GET', `/v2/invoicing/invoices/${inv.id}`);
        const url = full.detail?.metadata?.recipient_view_url;
        if (!url) throw new Error('paypal: invoice has no payer link');
        return { url, ref: inv.id };
      },

      async status(ref) {
        // A synthetic ref (duplicate invoice id, capture unknown) can't be looked up; the capture
        // webhook, which PayPal retries for days, settles it.
        if (ref.startsWith('paypal-invoice:')) return 'unknown';
        const c = await call<{ status?: string }>('GET', `/v2/payments/captures/${encodeURIComponent(ref)}`).catch((e) => {
          if (e instanceof PaypalHttpError && e.status === 404) return {} as { status?: string };
          throw e;
        });
        return CAPTURE_STATUS[String(c.status)] ?? 'unknown';
      },

      async payLinkStatus(ref) {
        const inv = await call<{ status?: string; payments?: { transactions?: { payment_id?: string }[] } }>('GET', `/v2/invoicing/invoices/${ref}`);
        if (inv.status !== 'PAID' && inv.status !== 'MARKED_AS_PAID') return { paid: false };
        return { paid: true, paymentRef: inv.payments?.transactions?.[0]?.payment_id ?? null };
      },

      async withdrawPayLink(ref) {
        await call('POST', `/v2/invoicing/invoices/${ref}/cancel`, { send_to_recipient: true, send_to_invoicer: false });
      },
    },

    async release({ paymentMethodRef }) {
      await call('DELETE', `/v3/vault/payment-tokens/${encodeURIComponent(paymentMethodRef)}`).catch((e) => {
        if (!(e instanceof PaypalHttpError) || e.status !== 404) throw e; // already gone is fine
      });
    },
  };
}

type Obj = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Obj) : {});

/**
 * Apply one VERIFIED PayPal event (verification and replay checks happen in the route). Every
 * engine step is compare-and-set, so a replay or an out-of-order event changes nothing.
 */
export async function applyPaypalEvent(engine: Engine, rail: PledgeRail, event: { event_type?: string; resource?: unknown }): Promise<string> {
  const r = obj(event.resource);
  switch (event.event_type) {
    case 'VAULT.PAYMENT-TOKEN.CREATED': {
      // We made the token ourselves (save.confirm); this is PayPal confirming it.
      const pledgeId = str(obj(r.customer).merchant_customer_id);
      const token = str(r.id);
      if (!pledgeId || !token) return 'not_a_pledge';
      const email = str(obj(obj(r.payment_source).paypal).email_address);
      return engine.onSetupSaved({ rail: 'paypal', pledgeId, checkoutRef: null, customerRef: str(obj(r.customer).id), setupRef: null, paymentMethodRef: token, email });
    }
    case 'PAYMENT.CAPTURE.COMPLETED': {
      const pledgeId = str(r.custom_id);
      const capture = str(r.id);
      if (!pledgeId || !capture) return 'not_a_pledge';
      return (await engine.onChargeSucceeded({ rail: 'paypal', pledgeId, paymentRef: capture })) ? 'collected' : 'ignored';
    }
    case 'PAYMENT.CAPTURE.DENIED':
    case 'PAYMENT.CAPTURE.DECLINED': {
      const pledgeId = str(r.custom_id);
      if (!pledgeId) return 'not_a_pledge';
      const code = event.event_type === 'PAYMENT.CAPTURE.DENIED' ? 'capture_denied' : 'capture_declined';
      return (await engine.onChargeFailed({ rail: 'paypal', pledgeId, paymentRef: str(r.id), code })) ? 'action_required' : 'ignored';
    }
    case 'INVOICING.INVOICE.PAID': {
      const inv = obj(r.invoice ?? r);
      const pledgeId = str(obj(inv.detail).reference);
      const invoiceId = str(inv.id);
      if (!pledgeId || !invoiceId) return 'not_a_pledge';
      const tx = (obj(inv.payments).transactions as Obj[] | undefined)?.[0];
      return (await engine.onPayLinkPaid({ rail: 'paypal', pledgeId, payLinkRef: invoiceId, paymentRef: str(tx?.payment_id) })) ? 'collected' : 'ignored';
    }
    case 'PAYMENT.CAPTURE.REFUNDED': {
      // The payload may be the refund (its capture behind the "up" link) or the capture itself.
      // Either way, ask PayPal for the capture's own status before acting.
      const up = (r.links as { rel?: string; href?: string }[] | undefined)?.find((l) => l.rel === 'up')?.href;
      const capture = up?.match(/\/captures\/([^/?#]+)/)?.[1] ?? (String(r.id ?? '').startsWith('CAP') || r.status === 'REFUNDED' || r.status === 'PARTIALLY_REFUNDED' ? str(r.id) : null);
      if (!capture) return 'no_capture';
      const st = await rail.collect.status?.(capture);
      if (st === 'partially_refunded') {
        // A refund carries the capture's running total; its own amount is only this refund's. A capture's
        // own amount is what was captured, so from that payload the refunded amount is not known.
        const total = up?.includes(capture) ? (obj(obj(r.seller_payable_breakdown).total_refunded_amount).value ?? obj(r.amount).value) : undefined;
        const refunded = total === undefined || !Number.isFinite(Number(total)) ? null : Math.round(Number(total) * 100);
        return engine.onPartialRefund({ rail: 'paypal', paymentRef: capture, refundedCents: refunded }) ? 'partially_refunded' : 'ignored';
      }
      if (st !== 'refunded') return `capture_${st ?? 'unknown'}`;
      return engine.onPaymentReversed({ rail: 'paypal', paymentRef: capture, kind: 'refunded' }) ? 'refunded' : 'ignored';
    }
    case 'CUSTOMER.DISPUTE.CREATED': {
      const capture = str((r.disputed_transactions as Obj[] | undefined)?.[0]?.seller_transaction_id);
      return capture && engine.onPaymentReversed({ rail: 'paypal', paymentRef: capture, kind: 'disputed' }) ? 'disputed' : 'ignored';
    }
    case 'CUSTOMER.DISPUTE.RESOLVED': {
      // Only an outcome that leaves the money with the seller puts the pledge back, as Stripe's "won".
      const outcome = str(obj(r.dispute_outcome).outcome_code);
      if (outcome !== 'RESOLVED_SELLER_FAVOUR' && outcome !== 'CANCELED_BY_BUYER') return `dispute_${(outcome ?? 'unknown').toLowerCase()}`;
      const capture = str((r.disputed_transactions as Obj[] | undefined)?.[0]?.seller_transaction_id);
      return capture && engine.onPaymentReversed({ rail: 'paypal', paymentRef: capture, kind: 'dispute_won' }) ? 'collected' : 'ignored';
    }
    default:
      return 'unhandled_type';
  }
}
