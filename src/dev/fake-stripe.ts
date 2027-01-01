/**
 * A small, stateful stand-in for the slice of the Stripe API upfund uses, so the whole
 * pledge-on-ship loop runs on a laptop with no Stripe account (`pnpm dev` with no keys) and in
 * tests. The real Stripe SDK talks to it (host/port override), and it sends real signed
 * webhooks, so upfund's code path is identical to production except for the counterparty.
 *
 * It is NOT Stripe. It implements only what upfund calls, with Stripe's shapes as documented.
 * The real test-mode run (README → "Stripe test mode") is the check that these assumptions hold.
 *
 * Never started when NODE_ENV=production; binds 127.0.0.1 only.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

type Obj = Record<string, unknown> & { id: string };
type Behavior = 'ok' | 'auth' | 'decline';

export interface FakeStripeOptions {
  webhookSecret: string;
  /** Deliver one signed webhook. Resolve with the HTTP status upfund answered. */
  deliver: (rawBody: string, signature: string) => Promise<number>;
  port?: number;
  /** Say every event and session is from live mode, to test that path (no real money: this is still the fake). */
  livemode?: boolean;
  /** Payment methods switched off in this account's settings: a Checkout page naming one is refused. */
  methodsOff?: string[];
}

export interface FakeStripe {
  port: number;
  baseUrl: string;
  state: Record<string, Map<string, Obj>>;
  events: { id: string; type: string; status: number }[];
  /** Every API call, as "METHOD /v1/path" (tests check what was, and wasn't, asked of Stripe). */
  log: string[];
  /** The account the key belongs to, and paths (by prefix) a restricted key may not use: tests change them. */
  account: { id: string; name: string; charges_enabled: boolean };
  refuse: Set<string>;
  /** Resolves once every queued webhook has been delivered. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

const newId = (prefix: string) => `${prefix}_${randomBytes(12).toString('hex')}`;
const nowSec = () => Math.floor(Date.now() / 1000);

/** Stripe's form encoding: a[b][0][c]=v → { a: { b: { 0: { c: v } } } }. */
function parseForm(raw: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of new URLSearchParams(raw)) {
    const path = key.replace(/\]/g, '').split('[');
    let node = out as Record<string, unknown>;
    path.forEach((seg, i) => {
      if (i === path.length - 1) node[seg] = value;
      else node = (node[seg] ??= {}) as Record<string, unknown>;
    });
  }
  return out;
}

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export async function startFakeStripe(opts: FakeStripeOptions): Promise<FakeStripe> {
  const state: Record<string, Map<string, Obj>> = {
    customers: new Map(),
    sessions: new Map(),
    setup_intents: new Map(),
    payment_methods: new Map(),
    payment_intents: new Map(),
    invoices: new Map(),
    charges: new Map(),
    accounts: new Map(),
    transfers: new Map(),
    webhook_endpoints: new Map(),
  };
  const account = { id: 'acct_fake', name: 'Fake Works', charges_enabled: true };
  const refuse = new Set<string>();
  const links = new Map<string, { account: string; to: string }>();
  const idempotent = new Map<string, { status: number; body: string }>();
  let failNext: string | null = null;
  let searchDown = false;
  const events: FakeStripe['events'] = [];
  const log: string[] = [];
  let queue: Promise<void> = Promise.resolve();
  let baseUrl = '';

  // ── Webhooks: queued, delivered in order after the API response, retried on non-2xx ──
  function emit(type: string, object: Obj) {
    const event = {
      id: newId('evt'),
      object: 'event',
      api_version: '2025-02-24.acacia',
      created: nowSec(),
      type,
      livemode: opts.livemode ?? false,
      pending_webhooks: 1,
      request: { id: null, idempotency_key: null },
      data: { object: structuredClone(object) },
    };
    queue = queue.then(async () => {
      await new Promise((r) => setImmediate(r)); // after the API call that caused it has answered
      const body = JSON.stringify(event);
      let status = 0;
      for (let attempt = 0; attempt < 3 && !(status >= 200 && status < 300); attempt++) {
        const t = nowSec();
        // An endpoint made through the API signs with its own secret, as Stripe's do.
        const hook = [...state.webhook_endpoints.values()].pop();
        const sig = createHmac('sha256', hook ? String(hook.secret) : opts.webhookSecret).update(`${t}.${body}`).digest('hex');
        status = await opts.deliver(body, `t=${t},v1=${sig}`).catch(() => 0);
      }
      events.push({ id: event.id, type, status });
    });
  }

  const err = (res: ServerResponse, status: number, error: Record<string, unknown>) => send(res, status, { error });
  function send(res: ServerResponse, status: number, body: unknown, type = 'application/json') {
    const text = type === 'application/json' ? JSON.stringify(body) : String(body);
    res.writeHead(status, { 'content-type': type });
    res.end(text);
    return { status, body: text };
  }
  const missing = (res: ServerResponse, what: string) =>
    err(res, 404, { type: 'invalid_request_error', code: 'resource_missing', message: `No such ${what}` });

  // ── API ──
  function api(method: string, path: string, p: Record<string, unknown>, res: ServerResponse) {
    const seg = path.split('/').filter(Boolean); // ['v1', 'customers', ...]
    const [, kind, id, action] = seg;
    const get = (map: string) => state[map].get(id);

    if ([...refuse].some((r) => path.startsWith(r))) return err(res, 403, { type: 'invalid_request_error', message: 'The provided key does not have the required permissions for this endpoint.' });
    if (kind === 'account' && method === 'GET') {
      return send(res, 200, { id: account.id, object: 'account', charges_enabled: account.charges_enabled, settings: { dashboard: { display_name: account.name } } });
    }
    if (kind === 'webhook_endpoints') {
      if (method === 'POST' && !id) {
        if (!/^https:/.test(String(p.url))) return err(res, 400, { type: 'invalid_request_error', param: 'url', message: 'Invalid URL: URL must be publicly accessible.' });
        const w: Obj = { id: newId('we'), object: 'webhook_endpoint', url: p.url, enabled_events: Object.values(p.enabled_events as object), api_version: p.api_version ?? null, status: 'enabled', secret: `whsec_${randomBytes(16).toString('hex')}` };
        state.webhook_endpoints.set(w.id, w);
        return send(res, 200, w);
      }
      if (!get('webhook_endpoints')) return missing(res, 'webhook endpoint');
      if (method === 'DELETE') state.webhook_endpoints.delete(id);
      return send(res, 200, { id, object: 'webhook_endpoint', deleted: method === 'DELETE' });
    }

    if (kind === 'customers' && method === 'POST' && id) return get('customers') ? send(res, 200, get('customers')) : missing(res, 'customer');
    if (kind === 'payment_intents' && method === 'POST' && id && !get('payment_intents')) return missing(res, 'payment intent');
    if (kind === 'setup_intents' && method === 'GET' && !id) return send(res, 200, { object: 'list', data: [], has_more: false, url: '/v1/setup_intents' });
    if (kind === 'customers' && method === 'POST' && !id) {
      // Test hook: a tax ID ending in 999999999 is refused, as Stripe refuses a malformed one.
      const taxes = Object.values((p.tax_id_data as Record<string, { type: string; value: string }>) ?? {});
      if (taxes.some((t) => /999999999$/.test(String(t.value)))) {
        return err(res, 400, { type: 'invalid_request_error', code: 'tax_id_invalid', param: 'tax_id_data[0][value]', message: 'Invalid value for eu_vat.' });
      }
      const c: Obj = {
        id: newId('cus'),
        object: 'customer',
        email: p.email ?? null,
        name: p.name ?? null,
        address: p.address ?? null,
        // Stripe's tax_id_data becomes the customer's tax IDs (shown in the invoice header, valid or not).
        tax_ids: Object.values((p.tax_id_data as Record<string, { type: string; value: string }>) ?? {}),
        metadata: p.metadata ?? {},
        description: p.description ?? null,
      };
      state.customers.set(c.id, c);
      return send(res, 200, c);
    }
    if (kind === 'customers' && method === 'GET' && id) return get('customers') ? send(res, 200, get('customers')) : missing(res, 'customer');

    if (kind === 'checkout' && seg[2] === 'sessions') {
      const sid = seg[3];
      if (method === 'POST' && !sid) {
        const types = Object.values((p.payment_method_types as Record<string, string>) ?? {});
        const off = types.find((t) => opts.methodsOff?.includes(t));
        if (off) return err(res, 400, { type: 'invalid_request_error', code: 'setup_intent_invalid_parameter', param: 'payment_method_types', message: `The payment method type "${off}" is invalid. Please also ensure the provided types are activated in your dashboard.` });
        const s: Obj = {
          id: `cs_test_${randomBytes(16).toString('hex')}`,
          object: 'checkout.session',
          mode: p.mode,
          payment_method_types: types,
          status: 'open',
          customer: p.customer ?? null,
          customer_details: null,
          metadata: p.metadata ?? {},
          success_url: p.success_url,
          cancel_url: p.cancel_url,
          expires_at: Number(p.expires_at) || nowSec() + 86400,
          custom_text: p.custom_text ?? null,
          amount_total: Object.values((p.line_items as Record<string, { quantity: string; price_data: { unit_amount: string } }>) ?? {}).reduce((a, l) => a + Number(l.quantity) * Number(l.price_data.unit_amount), 0) || null,
          payment_status: 'unpaid',
          payment_data: p.payment_intent_data ?? null, // the fake's own, for when it is paid
          setup_intent: null,
          payment_intent: null,
          livemode: opts.livemode ?? false,
        };
        s.url = `${baseUrl}/checkout/${s.id}`;
        if (p.mode === 'setup') {
          const si: Obj = {
            id: newId('seti'),
            object: 'setup_intent',
            status: 'requires_payment_method',
            customer: p.customer ?? null,
            payment_method: null,
            usage: 'off_session',
            metadata: ((p.setup_intent_data as Record<string, unknown>)?.metadata as object) ?? {},
          };
          state.setup_intents.set(si.id, si);
          s.setup_intent = si.id;
        }
        state.sessions.set(s.id, s);
        return send(res, 200, s);
      }
      const s = state.sessions.get(sid);
      if (!s) return missing(res, 'checkout session');
      if (method === 'GET') return send(res, 200, s);
      if (method === 'POST' && seg[4] === 'expire') {
        if (s.status !== 'open') {
          return err(res, 400, { type: 'invalid_request_error', message: `Only open sessions can be expired (is ${s.status}).` });
        }
        s.status = 'expired';
        emit('checkout.session.expired', s);
        return send(res, 200, s);
      }
    }

    if (kind === 'setup_intents' && method === 'GET') return get('setup_intents') ? send(res, 200, get('setup_intents')) : missing(res, 'setup intent');

    if (kind === 'payment_methods' && method === 'POST' && action === 'detach') {
      const pm = get('payment_methods');
      if (!pm) return missing(res, 'payment method');
      if (!pm.customer) return err(res, 400, { type: 'invalid_request_error', message: 'The payment method is not attached.' });
      pm.customer = null;
      return send(res, 200, pm);
    }

    // Search by metadata (Stripe's query language, the one clause the rail uses):
    // metadata['pledge_id']:'<id>'. Immediate here; Stripe's lags up to a minute.
    if (kind === 'invoices' && method === 'GET' && id === 'search') {
      if (searchDown) return err(res, 400, { type: 'invalid_request_error', message: 'Fake: search is unavailable (a test said so).' });
      const m = /metadata\[['"]([\w-]+)['"]\]:['"]([^'"]*)['"]/.exec(String(p.query ?? ''));
      const data = m ? [...state.invoices.values()].filter((o) => (o.metadata as Record<string, string>)?.[m[1]] === m[2]).reverse() : [];
      return send(res, 200, { object: 'search_result', data: data.slice(0, Number(p.limit) || 10), has_more: false, url: '/v1/invoices/search' });
    }
    // Lists, filtered by customer (what the rail uses to adopt an existing charge or invoice), in pages.
    if ((kind === 'payment_intents' || kind === 'invoices') && method === 'GET' && !id) {
      const data = [...state[kind].values()].filter((o) => !p.customer || o.customer === p.customer).reverse();
      const from = p.starting_after ? data.findIndex((o) => o.id === p.starting_after) + 1 : 0;
      const to = from + (Number(p.limit) || 10);
      return send(res, 200, { object: 'list', data: data.slice(from, to), has_more: data.length > to, url: `/v1/${kind}` });
    }

    if (kind === 'payment_intents' && method === 'POST' && !id) {
      const pm = state.payment_methods.get(String(p.payment_method));
      if (!pm) return missing(res, 'payment method');
      if (pm.customer !== p.customer) {
        return err(res, 400, { type: 'invalid_request_error', message: 'The payment method does not belong to this customer (detached?).' });
      }
      const behavior = (pm.metadata as { fake_behavior?: Behavior }).fake_behavior ?? 'ok';
      const pi: Obj = {
        id: newId('pi'),
        object: 'payment_intent',
        amount: Number(p.amount),
        currency: p.currency,
        customer: p.customer,
        payment_method: pm.id,
        off_session: p.off_session === 'true',
        description: p.description ?? null,
        receipt_email: p.receipt_email ?? null,
        metadata: p.metadata ?? {},
        status: behavior === 'ok' ? 'succeeded' : 'requires_payment_method',
        last_payment_error: null,
      };
      state.payment_intents.set(pi.id, pi);
      if (behavior === 'ok') {
        emit('payment_intent.succeeded', pi);
        return send(res, 200, pi);
      }
      const code = behavior === 'auth' ? 'authentication_required' : 'card_declined';
      pi.last_payment_error = { code, type: 'card_error' };
      emit('payment_intent.payment_failed', pi);
      return err(res, 402, { type: 'card_error', code, message: `Fake: ${code}`, payment_intent: pi });
    }

    if (kind === 'invoices') {
      if (method === 'POST' && !id) {
        const inv: Obj = {
          id: newId('in'),
          object: 'invoice',
          status: 'draft',
          customer: p.customer,
          collection_method: p.collection_method,
          days_until_due: Number(p.days_until_due) || null,
          description: p.description ?? null,
          footer: p.footer ?? null,
          // Up to four {name, value} pairs, shown in the invoice header (a PO number, say).
          custom_fields: Object.values((p.custom_fields as Record<string, { name: string; value: string }>) ?? {}),
          auto_advance: p.auto_advance === 'true',
          metadata: p.metadata ?? {},
          amount_due: 0,
          hosted_invoice_url: null,
          payment_intent: null,
          sent: false,
        };
        state.invoices.set(inv.id, inv);
        return send(res, 200, inv);
      }
      const inv = get('invoices');
      if (!inv) return missing(res, 'invoice');
      if (method === 'GET') return send(res, 200, inv);
      if (method === 'DELETE') {
        if (inv.status !== 'draft') return err(res, 400, { type: 'invalid_request_error', message: 'You can only delete draft invoices.' });
        state.invoices.delete(inv.id);
        return send(res, 200, { id: inv.id, object: 'invoice', deleted: true });
      }
      if (action === 'finalize') {
        if (inv.status !== 'draft') return err(res, 400, { type: 'invalid_request_error', message: 'Invoice is not a draft.' });
        inv.status = 'open';
        inv.hosted_invoice_url = `${baseUrl}/invoice/${inv.id}`;
        return send(res, 200, inv);
      }
      if (action === 'send') {
        if (inv.status !== 'open') return err(res, 400, { type: 'invalid_request_error', message: 'Invoice is not open.' });
        inv.sent = true;
        inv.emails = Number(inv.emails ?? 0) + 1; // the real one emails the customer each time it is asked
        return send(res, 200, inv);
      }
      if (action === 'void') {
        if (inv.status !== 'open') return err(res, 400, { type: 'invalid_request_error', message: `Cannot void a ${inv.status} invoice.` });
        inv.status = 'void';
        emit('invoice.voided', inv);
        return send(res, 200, inv);
      }
    }

    // ── Connect: creators' accounts, transfers to them, and taking one back ──
    if (kind === 'payment_intents' && method === 'GET' && id) {
      const pi = get('payment_intents');
      if (!pi) return missing(res, 'payment intent');
      const ch = state.charges.get(String(pi.latest_charge));
      return send(res, 200, { ...pi, latest_charge: ch && Object.keys(p).some((k) => k.startsWith('expand')) ? ch : (pi.latest_charge ?? null) });
    }
    if (kind === 'transfers' && method === 'GET' && !id) {
      const data = [...state.transfers.values()].filter((t) => !p.transfer_group || t.transfer_group === p.transfer_group);
      return send(res, 200, { object: 'list', data, has_more: false, url: '/v1/transfers' });
    }
    if (kind === 'transfers' && method === 'POST' && !id) {
      const ch = state.charges.get(String(p.source_transaction)), acct = state.accounts.get(String(p.destination));
      if (!ch) return missing(res, 'charge');
      if (!acct || !accountReady(acct)) return err(res, 400, { type: 'invalid_request_error', code: 'insufficient_capabilities_for_transfer', message: 'Your destination account needs to have at least one of the following capabilities enabled: transfers.' });
      const used = [...state.transfers.values()].filter((t) => t.source_transaction === ch.id).reduce((a, t) => a + Number(t.amount) - Number(t.amount_reversed), 0);
      if (used + Number(p.amount) > Number(ch.amount)) return err(res, 400, { type: 'invalid_request_error', message: 'The transfers from this charge would be more than the charge.' });
      const t: Obj = { id: newId('tr'), object: 'transfer', amount: Number(p.amount), amount_reversed: 0, reversed: false, currency: p.currency, destination: acct.id, source_transaction: ch.id, transfer_group: p.transfer_group ?? null, description: p.description ?? null, metadata: p.metadata ?? {} };
      state.transfers.set(t.id, t);
      return send(res, 200, t);
    }
    if (kind === 'transfers' && id) {
      const t = get('transfers');
      if (!t) return missing(res, 'transfer');
      if (method === 'GET') return send(res, 200, t);
      if (action === 'reversals') {
        const amount = Number(p.amount ?? t.amount);
        if (amount > Number(t.amount) - Number(t.amount_reversed)) return err(res, 400, { type: 'invalid_request_error', message: 'More than is left of this transfer.' });
        t.amount_reversed = Number(t.amount_reversed) + amount;
        t.reversed = t.amount_reversed === t.amount;
        return send(res, 200, { id: newId('trr'), object: 'transfer_reversal', amount, transfer: t.id });
      }
    }
    // The maintainer gives money back in Stripe's dashboard; this is the same call.
    if (kind === 'refunds' && method === 'POST') {
      const pi = state.payment_intents.get(String(p.payment_intent)), ch = state.charges.get(String(pi?.latest_charge));
      if (!ch) return missing(res, 'charge');
      ch.amount_refunded = Number(ch.amount_refunded) + Number(p.amount ?? Number(ch.amount) - Number(ch.amount_refunded));
      ch.refunded = ch.amount_refunded === ch.amount;
      emit('charge.refunded', ch);
      return send(res, 200, { id: newId('re'), object: 'refund', payment_intent: pi!.id });
    }

    if (kind === 'invoiceitems' && method === 'POST') {
      const inv = state.invoices.get(String(p.invoice));
      if (!inv) return missing(res, 'invoice');
      if (inv.status !== 'draft') return err(res, 400, { type: 'invalid_request_error', message: 'Invoice is not a draft.' });
      inv.amount_due = Number(inv.amount_due) + Number(p.amount);
      return send(res, 200, { id: newId('ii'), object: 'invoiceitem', invoice: inv.id, amount: Number(p.amount) });
    }

    return err(res, 404, { type: 'invalid_request_error', message: `Fake Stripe does not implement ${method} ${path}` });
  }

  const accountReady = (a: Obj) => (a.configuration as { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: string } } } } }).recipient.capabilities.stripe_balance.stripe_transfers.status === 'active';
  /** Accounts v2: JSON in, JSON out. */
  function v2(method: string, path: string, p: Record<string, unknown>, res: ServerResponse) {
    if (path === '/v2/core/accounts' && method === 'POST') {
      const a: Obj = { id: newId('acct'), object: 'v2.core.account', contact_email: p.contact_email, display_name: p.display_name, dashboard: p.dashboard, identity: p.identity, metadata: p.metadata ?? {}, livemode: opts.livemode ?? false, configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true, status: 'restricted' } } } } } };
      state.accounts.set(a.id, a);
      return send(res, 200, a);
    }
    if (path === '/v2/core/account_links' && method === 'POST') {
      if (!state.accounts.has(String(p.account))) return missing(res, 'account');
      const id = newId('link'), to = (p.use_case as { account_onboarding: { return_url: string } }).account_onboarding.return_url;
      links.set(id, { account: String(p.account), to });
      return send(res, 200, { object: 'v2.core.account_link', account: p.account, url: `${baseUrl}/onboard/${id}`, expires_at: new Date(Date.now() + 300_000).toISOString(), use_case: p.use_case });
    }
    const a = method === 'GET' ? state.accounts.get(path.split('/')[4] ?? '') : undefined;
    return a ? send(res, 200, a) : missing(res, 'account');
  }

  // ── Hosted pages (what checkout.stripe.com and invoice.stripe.com would show) ──
  const page = (title: string, inner: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:480px;margin:40px auto;padding:0 16px;color:#1a1a22}
.banner{background:#fff4cc;border:1px solid #e6c200;border-radius:8px;padding:10px 12px;font-size:14px;margin-bottom:20px}
.card{border:1px solid #ddd;border-radius:12px;padding:20px}label{display:block;margin:10px 0}
input[type=email]{width:100%;padding:8px;font:inherit;box-sizing:border-box}button{font:inherit;padding:10px 16px;border-radius:8px;border:0;background:#635bff;color:#fff;cursor:pointer}
.muted{color:#666;font-size:14px}.consent{background:#f6f6f9;border-radius:8px;padding:10px;font-size:14px}</style></head>
<body><div class="banner"><strong>Fake Stripe</strong>: local development only. No card is collected and no money moves.</div>${inner}</body></html>`;

  function checkoutPage(s: Obj) {
    if (s.status !== 'open') return page('Checkout closed', `<div class="card"><h2>This checkout is ${esc(s.status)}.</h2></div>`);
    const msg = ((s.custom_text as { submit?: { message?: string } } | null)?.submit?.message) ?? '';
    return page(
      s.mode === 'setup' ? 'Save your card' : 'Pay',
      `<div class="card"><h2>${s.mode === 'setup' ? 'Save a card for later' : 'Pay'}</h2>
<form method="post" action="/checkout/${esc(s.id)}">
<label>Email <input type="email" name="email" required value="" placeholder="you@example.com"></label>
${s.mode === 'setup' ? `<fieldset><legend class="muted">Which test card?</legend>
<label><input type="radio" name="behavior" value="ok" checked> Works when charged later</label>
<label><input type="radio" name="behavior" value="auth"> Bank asks for authentication when charged later</label>
<label><input type="radio" name="behavior" value="decline"> Declined when charged later</label></fieldset>` : `<p><strong>$${(Number(s.amount_total) / 100).toFixed(2)}</strong></p>`}
${msg ? `<p class="consent">${esc(msg)}</p>` : ''}
<button type="submit" name="action" value="save">${s.mode === 'setup' ? 'Save card' : 'Pay'}</button>
<a class="muted" href="${esc(s.cancel_url)}">Cancel</a></form></div>`,
    );
  }

  /** A card is charged at once. 2.9% + 30 cents, as Stripe charges a US card. */
  function payCheckout(s: Obj, email: string | null) {
    const amount = Number(s.amount_total), data = (s.payment_data ?? {}) as { metadata?: object; transfer_group?: string };
    const pi: Obj = { id: newId('pi'), object: 'payment_intent', amount, currency: 'usd', customer: null, status: 'succeeded', metadata: data.metadata ?? {}, transfer_group: data.transfer_group ?? null };
    const ch: Obj = { id: newId('ch'), object: 'charge', amount, amount_refunded: 0, refunded: false, currency: 'usd', payment_intent: pi.id, balance_transaction: { id: newId('txn'), object: 'balance_transaction', amount, fee: Math.round(amount * 0.029) + 30 } };
    pi.latest_charge = ch.id;
    state.payment_intents.set(pi.id, pi);
    state.charges.set(ch.id, ch);
    Object.assign(s, { status: 'complete', payment_status: 'paid', payment_intent: pi.id, customer_details: { email } });
    emit('payment_intent.succeeded', pi);
    emit('checkout.session.completed', s);
  }

  function completeCheckout(s: Obj, form: Record<string, unknown>) {
    const behavior = (['ok', 'auth', 'decline'].includes(String(form.behavior)) ? form.behavior : 'ok') as Behavior;
    const email = String(form.email ?? '').trim() || null;
    if (s.mode === 'payment') return payCheckout(s, email);
    const pm: Obj = {
      id: newId('pm'),
      object: 'payment_method',
      type: 'card',
      card: { brand: 'visa', last4: behavior === 'ok' ? '4242' : behavior === 'auth' ? '3184' : '0002' },
      customer: s.customer,
      metadata: { fake_behavior: behavior },
    };
    state.payment_methods.set(pm.id, pm);
    const cus = state.customers.get(String(s.customer));
    if (cus && !cus.email) cus.email = email;
    const si = state.setup_intents.get(String(s.setup_intent));
    if (si) {
      si.status = 'succeeded';
      si.payment_method = pm.id;
    }
    s.status = 'complete';
    s.customer_details = { email };
    emit('checkout.session.completed', s);
    if (si) emit('setup_intent.succeeded', si);
  }

  function invoicePage(inv: Obj) {
    const amount = `$${(Number(inv.amount_due) / 100).toFixed(2)}`;
    const cus = state.customers.get(String(inv.customer));
    const fields = [
      ...(cus?.name ? [{ name: 'Billed to', value: String(cus.name) }] : []),
      ...((inv.custom_fields as { name: string; value: string }[] | undefined) ?? []),
      ...(((cus?.tax_ids as { type: string; value: string }[] | undefined) ?? []).map((t) => ({ name: `Tax ID (${t.type})`, value: t.value }))),
      ...(inv.days_until_due ? [{ name: 'Due', value: `${inv.days_until_due} days after it was sent` }] : []),
    ];
    const header = fields.length ? `<dl class="muted">${fields.map((f) => `<dt><strong>${esc(f.name)}</strong></dt><dd>${esc(f.value)}</dd>`).join('')}</dl>` : '';
    if (inv.status !== 'open') return page('Invoice', `<div class="card"><h2>Invoice ${esc(inv.status)}</h2><p>${amount}</p>${header}</div>`);
    return page(
      'Pay invoice',
      `<div class="card"><h2>${amount} due</h2>${header}<p class="muted">${esc(inv.description)}</p>
<form method="post" action="/invoice/${esc(inv.id)}/pay"><button type="submit">Pay ${amount}</button></form></div>`,
    );
  }

  function payInvoice(inv: Obj) {
    const pi: Obj = {
      id: newId('pi'),
      object: 'payment_intent',
      amount: inv.amount_due,
      currency: 'usd',
      customer: inv.customer,
      status: 'succeeded',
      metadata: {},
    };
    state.payment_intents.set(pi.id, pi);
    inv.status = 'paid';
    inv.payment_intent = pi.id;
    emit('payment_intent.succeeded', pi); // no pledge metadata: upfund must ignore it
    emit('invoice.paid', inv);
  }

  // ── HTTP ──
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', baseUrl);
    const method = req.method ?? 'GET';
    try {
      // Dev-only hooks for tests: forget idempotency keys (Stripe prunes them after ~24 hours), and
      // refuse the next API call whose path contains a string (a 4xx: the SDK doesn't retry it).
      if (url.pathname === '/_dev/forget-idempotency' && method === 'POST') {
        idempotent.clear();
        return void send(res, 200, { ok: true });
      }
      if (url.pathname === '/_dev/search-down' && method === 'POST') {
        searchDown = String(parseForm(raw).down ?? '1') === '1';
        return void send(res, 200, { ok: true, searchDown });
      }
      if (url.pathname === '/_dev/fail-next' && method === 'POST') {
        failNext = String(parseForm(raw).path ?? '') || null;
        return void send(res, 200, { ok: true });
      }
      if (/^\/v[12]\//.test(url.pathname) && failNext && url.pathname.includes(failNext)) {
        failNext = null;
        return void err(res, 400, { type: 'invalid_request_error', message: 'Fake: refused once by a test (the process stops here).' });
      }
      if (/^\/v[12]\//.test(url.pathname)) {
        log.push(`${method} ${url.pathname}`);
        if (/revoked/.test(String(req.headers.authorization))) return void err(res, 401, { type: 'invalid_request_error', message: 'Invalid API Key provided: rk_test_****oked' });
        const key = req.headers['idempotency-key'];
        const ik = method === 'POST' && typeof key === 'string' ? `${url.pathname}:${key}` : null;
        if (ik && idempotent.has(ik)) {
          const hit = idempotent.get(ik)!;
          res.writeHead(hit.status, { 'content-type': 'application/json', 'idempotent-replayed': 'true' });
          return void res.end(hit.body);
        }
        const params = method === 'GET' ? Object.fromEntries(url.searchParams) : parseForm(raw);
        const out = url.pathname.startsWith('/v2/') ? v2(method, url.pathname, method === 'GET' ? params : JSON.parse(raw || '{}'), res) : api(method, url.pathname, params, res);
        if (ik && out) idempotent.set(ik, out);
        return;
      }
      const [, area, id, sub] = url.pathname.split('/');
      if (area === 'checkout' && id) {
        const s = state.sessions.get(id);
        if (!s) return void send(res, 404, 'Not found', 'text/plain');
        if (method === 'GET') return void send(res, 200, checkoutPage(s), 'text/html; charset=utf-8');
        const form = parseForm(raw);
        if (s.status !== 'open') return void send(res, 409, checkoutPage(s), 'text/html; charset=utf-8');
        completeCheckout(s, form);
        const to = String(s.success_url).replace('{CHECKOUT_SESSION_ID}', s.id);
        res.writeHead(303, { location: to });
        return void res.end();
      }
      if (area === 'onboard' && id) {
        const link = links.get(id);
        if (!link) return void send(res, 404, 'Not found', 'text/plain');
        if (method === 'GET') return void send(res, 200, page('Getting paid', '<div class="card"><h2>Where should your money go?</h2><p class="muted">The real Stripe asks who you are and for a bank account here.</p><form method="post"><button name="done" value="1">Use a pretend bank account</button> <button name="done" value="0">Not now</button></form></div>'), 'text/html; charset=utf-8');
        const a = state.accounts.get(link.account)!;
        if (parseForm(raw).done !== '0') (a.configuration as { recipient: unknown }).recipient = { capabilities: { stripe_balance: { stripe_transfers: { requested: true, status: 'active' } } } };
        links.delete(id);
        res.writeHead(303, { location: link.to });
        return void res.end();
      }
      if (area === 'invoice' && id) {
        const inv = state.invoices.get(id);
        if (!inv) return void send(res, 404, 'Not found', 'text/plain');
        if (method === 'POST' && sub === 'pay' && inv.status === 'open') payInvoice(inv);
        return void send(res, 200, invoicePage(inv), 'text/html; charset=utf-8');
      }
      if (url.pathname === '/_state') {
        const dump = Object.fromEntries(Object.entries(state).map(([k, m]) => [k, [...m.values()]]));
        return void send(res, 200, { ...dump, events });
      }
      send(res, 404, 'Not found', 'text/plain');
    } catch (e) {
      send(res, 500, { error: { type: 'api_error', message: String(e) } });
    }
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;

  return {
    port,
    baseUrl,
    state,
    events,
    log,
    account,
    refuse,
    async idle() {
      let seen: Promise<void> | null = null;
      while (seen !== queue) {
        seen = queue;
        await queue;
      }
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
