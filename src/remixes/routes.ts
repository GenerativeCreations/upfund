/** What a buyer and a creator see: the sale page, the receipt, and the creator's own page. */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { CoreError } from '../core';
import { publicBase } from '../routes/pledges';
import { sendPage } from '../routes/board';
import { notFoundPage } from '../render/pages';
import { html, safeUrl, type Raw } from '../render/html';
import { buy, checkPayee, offerBySlug, onboard, payeeByLink, receipt, usd } from './index';
import type { Sheet } from './split';

const limit = (max: number) => ({ config: { rateLimit: { max, timeWindow: '1 minute' } } });

function page(title: string, main: Raw, next?: string): string {
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">${next ? html`<meta http-equiv="refresh" content="${next}">` : ''}<title>${title}</title><link rel="stylesheet" href="/upfund.css"></head><body><main class="upf-wrap upf-item">
<p class="upf-note">This is a test. Only pretend cards work, and no real money moves.</p>
${main}</main></body></html>`.value;
}
/** On to the payment company. (A form may not redirect to another site here, so this page does it.) */
const onward = (reply: FastifyReply, url: string, to: string) => sendPage(reply, 200, page('One moment', html`<h1>One moment</h1><p><a href="${safeUrl(url)}">Continue to ${to}</a></p>`, `0;url=${safeUrl(url)}`));

const madeFrom = (s: Sheet, work: string) => {
  const w = s.works.find((x) => x.work === work)!;
  const from = w.from.map((f) => s.works.find((x) => x.work === f.work)!.title);
  return from.length ? `Made from ${from.join(', ')}` : 'Made from scratch';
};
const table = (s: Sheet, rows: { work: string; cents: number; note?: string }[]) => html`<ul class="upf-parts">${rows.map((r) => {
  const w = s.works.find((x) => x.work === r.work)!;
  return html`<li class="upf-card"><p class="row upf-part"><strong>${w.creator || w.title}</strong><strong>${usd(r.cents)}</strong></p><p class="small upf-muted">${w.creator ? html`${w.title}. ` : ''}${madeFrom(s, r.work)}.${r.note ? ` ${r.note}` : ''}</p></li>`;
})}</ul>`;

const SENT: Record<string, string> = { kept: 'Stays with the owner of this shop.', waiting: 'On its way.', sent: 'Paid.', failed: 'Not through yet. It is tried again every hour.', taken_back: 'Given back.' };

export default async function remixRoutes(app: FastifyInstance) {
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body)))));
  // Links here carry a secret: they go into no other site's logs.
  const secret = (reply: FastifyReply) => reply.header('cache-control', 'no-store');
  const oops = (reply: FastifyReply, e: unknown) => {
    // A restricted key may be allowed pledges and not Connect, which pays creators.
    if ((e as { type?: string }).type === 'StripePermissionError') return sendPage(reply, 503, page('Not now', html`<h1>Not now</h1><p>The Stripe key of this site is not allowed to pay creators. Its owner can add the Connect permissions to the key in Stripe.</p>`));
    if (!(e instanceof CoreError)) throw e;
    return e.status === 404 ? sendPage(reply, 404, notFoundPage('There is nothing for sale here, or the link is not complete.')) : sendPage(reply, e.status, page('Not now', html`<h1>Not now</h1><p>${e.code === 'offer_closed' ? 'This is no longer for sale.' : e.code === 'remix_sales_are_test_only' ? 'Remix sales take no real money yet.' : 'Payments are not set up here.'}</p>`));
  };

  app.get('/remix/:slug', async (req, reply) => {
    const o = offerBySlug((req.params as { slug: string }).slug);
    if (!o) return sendPage(reply, 404, notFoundPage('There is nothing for sale here.'));
    return sendPage(reply, 200, page(o.title, html`<h1>${o.title}</h1>
<p>${usd(o.price_cents)}, and part of it goes to everyone whose work is in it.</p>
${o.closed_at ? html`<p class="upf-note">This is no longer for sale.</p>` : html`<form method="post" action="/remix/${o.slug}/buy"><button type="submit">Buy for ${usd(o.price_cents)}</button></form>`}
<h2>Who gets what</h2>${table(o.sheet, o.parts.filter((p) => p.cents))}
<p class="small upf-muted">The card company keeps a small fee first. Everyone shares it, so each part is a little less than shown.</p>`));
  });
  app.post('/remix/:slug/buy', limit(10), async (req, reply) => {
    try {
      return onward(reply, await buy((req.params as { slug: string }).slug, publicBase(req)), 'the payment page');
    } catch (e) {
      return oops(reply, e);
    }
  });

  app.get('/remix/receipt/:id', async (req, reply) => {
    secret(reply);
    try {
      const { sale, offer, payouts } = receipt((req.params as { id: string }).id, (req.query as { t?: string }).t);
      if (sale.status === 'open') return sendPage(reply, 200, page('Waiting for the payment', html`<h1>Waiting for the payment</h1><p>This page looks again every few seconds.</p>`, '3'));
      const back = sale.status !== 'paid';
      const words = { paid: 'Thank you', refunded: 'Your money was given back', disputed: 'This payment is being looked into' }[sale.status];
      return sendPage(reply, 200, page(words, html`<h1>${words}</h1>
<p>You paid ${usd(sale.price_cents)} for ${offer.title}. The card company kept ${usd(sale.fee_cents ?? 0)}.${sale.back_cents && !back ? ` You got ${usd(sale.back_cents)} back.` : ''}</p>
${offer.delivery_url && !back ? html`<p><a href="${safeUrl(offer.delivery_url)}">Get what you bought</a></p>` : ''}
<h2>Where the rest went</h2>${table(offer.sheet, payouts.map((p) => ({ work: p.work, cents: p.cents - (back ? 0 : p.back_cents), note: back && p.status === 'kept' ? SENT.taken_back : SENT[p.status] })))}`));
    } catch (e) {
      return oops(reply, e);
    }
  });

  app.get('/remix/payee/:id', limit(30), async (req, reply) => {
    secret(reply);
    const { id } = req.params as { id: string }, t = String((req.query as { t?: string }).t ?? '');
    try {
      const p = payeeByLink(id, t), ready = await checkPayee(p);
      return sendPage(reply, 200, page('Getting paid', html`<h1>Hello ${p.name}</h1>
<p>${ready ? 'You are ready. Your part of every sale is sent to you by itself.' : 'Say who you are and where your money goes. You do that with Stripe, the payment company. This site never sees it.'}</p>
<form method="post" action="/remix/payee/${id}"><input type="hidden" name="t" value="${t}"><button type="submit">${ready ? 'Change where it goes' : 'Continue with Stripe'}</button></form>`));
    } catch (e) {
      return oops(reply, e);
    }
  });
  app.post('/remix/payee/:id', limit(10), async (req, reply) => {
    secret(reply);
    const { id } = req.params as { id: string }, t = String((req.body as { t?: string } | undefined)?.t ?? '');
    try {
      return onward(reply, await onboard(payeeByLink(id, t), `${publicBase(req)}/remix/payee/${id}?t=${encodeURIComponent(t)}`), 'Stripe');
    } catch (e) {
      return oops(reply, e);
    }
  });
}
