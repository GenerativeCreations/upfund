/**
 * A small, stateful stand-in for the slice of PayPal's REST API the PayPal rail uses (vault v3,
 * orders v2, invoicing v2, webhook verification), shaped after PayPal's published OpenAPI specs.
 * Test-only. It is not PayPal: the sandbox run in the README is the check that these shapes hold.
 */
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

type Obj = Record<string, unknown> & { id: string };

export interface FakePaypal {
  baseUrl: string;
  captures: Map<string, Obj>;
  setupTokens: Map<string, Obj>;
  paymentTokens: Map<string, Obj>;
  orders: Map<string, Obj>;
  invoices: Map<string, Obj>;
  webhooks: { id: string; type: string; status: number }[];
  /** The merchant refunds part of a capture: PayPal's event carries the refund, with the running total. */
  refund(captureId: string, cents: number): Promise<void>;
  /** Any other event, signed and delivered like the rest. */
  send(type: string, resource: object): void;
  idle(): Promise<void>;
  close(): Promise<void>;
}

export const FAKE_PAYPAL_WEBHOOK_ID = 'WH-FAKE-1';
const SIGNING_SECRET = 'fake-paypal-signing';
export const fakeSignature = (transmissionId: string, eventId: string) =>
  createHmac('sha256', SIGNING_SECRET).update(`${transmissionId}|${FAKE_PAYPAL_WEBHOOK_ID}|${eventId}`).digest('hex');

export async function startFakePaypal(deliver: (body: string, headers: Record<string, string>) => Promise<number>): Promise<FakePaypal> {
  let n = 0;
  const next = (p: string) => `${p}${(++n).toString().padStart(6, '0')}`;
  const setupTokens = new Map<string, Obj>();
  const paymentTokens = new Map<string, Obj>();
  const orders = new Map<string, Obj>();
  const captures = new Map<string, Obj>();
  const invoices = new Map<string, Obj>();
  const byRequestId = new Map<string, { status: number; body: string }>();
  const usedInvoiceIds = new Set<string>();
  const webhooks: FakePaypal['webhooks'] = [];
  let queue: Promise<void> = Promise.resolve();
  let baseUrl = '';

  function emit(type: string, resource: unknown) {
    const event = { id: next('WH-EVT-'), event_type: type, resource_type: 'x', create_time: new Date().toISOString(), resource };
    queue = queue.then(async () => {
      await new Promise((r) => setImmediate(r));
      const tid = next('T');
      const status = await deliver(JSON.stringify(event), {
        'content-type': 'application/json',
        'paypal-auth-algo': 'SHA256withRSA',
        'paypal-cert-url': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-FAKE',
        'paypal-transmission-id': tid,
        'paypal-transmission-sig': fakeSignature(tid, event.id),
        'paypal-transmission-time': new Date().toISOString(),
      }).catch(() => 0);
      webhooks.push({ id: event.id, type, status });
    });
  }

  const json = (res: ServerResponse, status: number, body: unknown) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(text);
    return { status, body: text };
  };
  const unprocessable = (res: ServerResponse, issue: string) =>
    json(res, 422, { name: 'UNPROCESSABLE_ENTITY', details: [{ issue }], message: issue });

  function api(method: string, path: string, body: Obj, res: ServerResponse) {
    const seg = path.split('/').filter(Boolean);
    if (path === '/v1/oauth2/token') return json(res, 200, { access_token: 'A21-fake', token_type: 'Bearer', expires_in: 32400 });

    if (path === '/v1/notifications/verify-webhook-signature') {
      const ev = body.webhook_event as { id?: string } | undefined;
      const ok = body.webhook_id === FAKE_PAYPAL_WEBHOOK_ID && body.transmission_sig === fakeSignature(String(body.transmission_id), String(ev?.id));
      return json(res, 200, { verification_status: ok ? 'SUCCESS' : 'FAILURE' });
    }

    if (seg[1] === 'vault' && seg[2] === 'setup-tokens') {
      if (method === 'POST') {
        const src = (body.payment_source as { paypal: Obj }).paypal;
        const st: Obj = {
          id: next('ST-'),
          status: 'PAYER_ACTION_REQUIRED',
          customer: { id: next('customer_'), merchant_customer_id: (body.customer as Obj | undefined)?.merchant_customer_id },
          payment_source: { paypal: { description: src.description, usage_type: src.usage_type, usage_pattern: src.usage_pattern } },
          experience: src.experience_context,
          permit_multiple: src.permit_multiple_payment_tokens === true,
        };
        st.links = [
          { rel: 'approve', href: `${baseUrl}/approve?token=${st.id}` },
          { rel: 'self', href: `${baseUrl}/v3/vault/setup-tokens/${st.id}` },
        ];
        setupTokens.set(st.id, st);
        return json(res, 201, st);
      }
      const st = setupTokens.get(seg[3]);
      return st ? json(res, 200, { id: st.id, status: st.status, customer: st.customer }) : json(res, 404, { name: 'RESOURCE_NOT_FOUND' });
    }

    if (seg[1] === 'vault' && seg[2] === 'payment-tokens') {
      if (method === 'POST') {
        const src = (body.payment_source as { token: { id: string } }).token;
        const st = setupTokens.get(src.id);
        if (!st) return json(res, 404, { name: 'RESOURCE_NOT_FOUND' });
        if (st.status !== 'APPROVED' && st.status !== 'VAULTED') return unprocessable(res, 'SETUP_TOKEN_NOT_APPROVED');
        // Unless asked for several, one payer has one token with a merchant, whichever customer saved it.
        const mine = st.permit_multiple ? null : [...paymentTokens.values()].find((t) => !t.deleted && t.payer === st.payer_email);
        if (mine) {
          st.status = 'VAULTED';
          return json(res, 200, mine);
        }
        const pt: Obj = {
          id: next('PT-'),
          payer: st.payer_email,
          customer: st.customer,
          payment_source: { paypal: { email_address: st.payer_email, usage_type: 'MERCHANT' } },
          behavior: st.behavior,
        };
        paymentTokens.set(pt.id, pt);
        st.status = 'VAULTED';
        emit('VAULT.PAYMENT-TOKEN.CREATED', { id: pt.id, customer: pt.customer, payment_source: pt.payment_source });
        return json(res, 201, pt);
      }
      if (method === 'DELETE') {
        const pt = paymentTokens.get(seg[3]);
        if (!pt || pt.deleted) return json(res, 404, { name: 'RESOURCE_NOT_FOUND' });
        pt.deleted = true;
        return json(res, 204, undefined);
      }
    }

    if (seg[1] === 'checkout' && seg[2] === 'orders' && method === 'POST') {
      const unit = (body.purchase_units as Obj[])[0];
      const vaultId = ((body.payment_source as { paypal: { vault_id: string } }).paypal).vault_id;
      const invoiceId = String(unit.invoice_id ?? '');
      if (invoiceId && usedInvoiceIds.has(invoiceId)) return unprocessable(res, 'DUPLICATE_INVOICE_ID');
      const pt = paymentTokens.get(vaultId);
      if (!pt || pt.deleted) return unprocessable(res, 'INVALID_RESOURCE_ID');
      if (pt.behavior === 'decline') return unprocessable(res, 'INSTRUMENT_DECLINED');
      if (invoiceId) usedInvoiceIds.add(invoiceId);
      const capture: Obj = { id: next('CAP-'), status: 'COMPLETED', custom_id: unit.custom_id, invoice_id: invoiceId, amount: unit.amount };
      captures.set(capture.id, capture);
      const order: Obj = { id: next('ORD-'), status: 'COMPLETED', purchase_units: [{ ...unit, payments: { captures: [capture] } }], stored_credential: (body.payment_source as { paypal: Obj }).paypal.stored_credential };
      orders.set(order.id, order);
      emit('PAYMENT.CAPTURE.COMPLETED', capture);
      return json(res, 201, order);
    }

    if (seg[1] === 'payments' && seg[2] === 'captures' && method === 'GET') {
      const c = captures.get(seg[3]);
      return c ? json(res, 200, c) : json(res, 404, { name: 'RESOURCE_NOT_FOUND' });
    }

    if (seg[1] === 'invoicing') {
      if (seg[2] === 'search-invoices') {
        const items = [...invoices.values()].filter((i) => (i.detail as Obj).reference === body.reference);
        return json(res, 200, { items, total_items: items.length });
      }
      if (seg[2] === 'invoices' && !seg[3] && method === 'POST') {
        const inv: Obj = { id: next('INV2-'), status: 'DRAFT', detail: { ...(body.detail as Obj), metadata: {} }, primary_recipients: body.primary_recipients, items: body.items };
        invoices.set(inv.id, inv);
        return json(res, 201, inv);
      }
      const inv = invoices.get(seg[3]);
      if (!inv) return json(res, 404, { name: 'RESOURCE_NOT_FOUND' });
      if (method === 'GET') return json(res, 200, inv);
      if (seg[4] === 'send') {
        if (inv.status !== 'DRAFT') return unprocessable(res, 'INVOICE_ALREADY_SENT');
        inv.status = 'SENT';
        (inv.detail as Obj).metadata = { recipient_view_url: `${baseUrl}/invoice/${inv.id}` };
        return json(res, 200, { href: `${baseUrl}/invoice/${inv.id}`, rel: 'payer-view' });
      }
      if (seg[4] === 'cancel') {
        if (inv.status === 'PAID') return unprocessable(res, 'CANT_CANCEL_PAID_INVOICE');
        inv.status = 'CANCELLED';
        return json(res, 204, undefined);
      }
    }
    return json(res, 404, { name: 'NOT_IMPLEMENTED_IN_FAKE', message: `${method} ${path}` });
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', baseUrl);
    const method = req.method ?? 'GET';

    if (url.pathname === '/approve') {
      // The payer logs in to PayPal and approves (or leaves). ?behavior=decline makes later charges fail.
      const st = setupTokens.get(String(url.searchParams.get('token')));
      if (!st) return void json(res, 404, { name: 'RESOURCE_NOT_FOUND' });
      const exp = st.experience as { return_url: string; cancel_url: string };
      if (url.searchParams.get('action') === 'cancel') {
        res.writeHead(302, { location: exp.cancel_url });
        return void res.end();
      }
      st.status = 'APPROVED';
      st.payer_email = url.searchParams.get('email') ?? 'payer@example.test';
      st.behavior = url.searchParams.get('behavior') ?? 'ok';
      const back = new URL(exp.return_url);
      back.searchParams.set('approval_token_id', st.id);
      res.writeHead(302, { location: back.toString() });
      return void res.end();
    }
    if (url.pathname.startsWith('/refund/') && method === 'POST') {
      // The merchant refunds a capture in full from the PayPal dashboard. PayPal's event carries
      // the REFUND object, which links "up" to its capture.
      const c = captures.get(url.pathname.split('/')[2]);
      if (!c) return void json(res, 404, { name: 'RESOURCE_NOT_FOUND' });
      c.status = 'REFUNDED';
      const refund = { id: next('REF-'), status: 'COMPLETED', amount: c.amount, links: [{ rel: 'up', href: `${baseUrl}/v2/payments/captures/${c.id}`, method: 'GET' }] };
      emit('PAYMENT.CAPTURE.REFUNDED', refund);
      return void json(res, 200, refund);
    }
    if (url.pathname.startsWith('/invoice/') && method === 'POST') {
      const inv = invoices.get(url.pathname.split('/')[2]);
      if (!inv || inv.status !== 'SENT') return void json(res, 409, { name: 'NOT_PAYABLE' });
      inv.status = 'PAID';
      inv.payments = { transactions: [{ payment_id: next('PAYID-') }] };
      emit('INVOICING.INVOICE.PAID', { invoice: inv });
      return void json(res, 200, inv);
    }

    const rid = req.headers['paypal-request-id'];
    const key = method === 'POST' && typeof rid === 'string' ? `${url.pathname}:${rid}` : null;
    if (key && byRequestId.has(key)) {
      const hit = byRequestId.get(key)!;
      res.writeHead(hit.status === 201 ? 200 : hit.status, { 'content-type': 'application/json' });
      return void res.end(hit.body);
    }
    const body = (raw && req.headers['content-type']?.includes('json') ? JSON.parse(raw) : {}) as Obj;
    const out = api(method, url.pathname, body, res);
    if (key && out && out.status < 500) byRequestId.set(key, out);
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    baseUrl,
    captures,
    setupTokens,
    paymentTokens,
    orders,
    invoices,
    webhooks,
    async refund(captureId, cents) {
      const c = captures.get(captureId)!;
      const total = Number(c.refunded_cents ?? 0) + cents;
      Object.assign(c, { refunded_cents: total, status: 'PARTIALLY_REFUNDED' });
      const usd = (v: number) => ({ currency_code: 'USD', value: (v / 100).toFixed(2) });
      emit('PAYMENT.CAPTURE.REFUNDED', { id: next('REF-'), status: 'COMPLETED', amount: usd(cents), seller_payable_breakdown: { gross_amount: usd(cents), total_refunded_amount: usd(total) }, links: [{ rel: 'up', href: `${baseUrl}/v2/payments/captures/${captureId}`, method: 'GET' }] });
    },
    send: (type, resource) => emit(type, resource),
    async idle() {
      let seen: Promise<void> | null = null;
      while (seen !== queue) {
        seen = queue;
        await queue;
      }
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
