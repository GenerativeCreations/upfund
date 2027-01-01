import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type Stripe from 'stripe';
import { engine } from '../pledges';
import { applyPaypalEvent, applyStripeEvent, railByName, type PaypalRail, type PaypalWebhookHeaders, type StripeRail } from '../rails';
import { applyRemixEvent } from '../remixes';
import { sqliteStore } from '../pledges/sqlite-store';

/**
 * Provider → upfund: the source of truth for every pledge. A pledge is saved, charged, paid or
 * reversed only because the provider said so here, verified (Stripe's signature; PayPal's own
 * verify call). Idempotent twice over: an event is recorded once its handler succeeds (a replay is
 * skipped), and every engine step is compare-and-set. A failed handler is not recorded and answers
 * 500, so the provider retries.
 */
export default async function providerWebhookRoutes(app: FastifyInstance) {
  // Verification needs the exact bytes sent, so this plugin keeps JSON bodies raw.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  async function apply(req: FastifyRequest, reply: FastifyReply, provider: string, id: string, type: string, run: () => Promise<string>) {
    if (sqliteStore.seenEvent(id)) return { received: true, duplicate: true };
    try {
      const result = await run();
      sqliteStore.recordEvent(provider, id, type);
      req.log.info({ provider, event: id, type, result }, 'provider webhook');
      return { received: true, result };
    } catch (err) {
      req.log.error({ err, provider, event: id }, 'provider webhook failed');
      return reply.code(500).send({ error: 'processing_failed' });
    }
  }

  app.post('/api/webhooks/stripe', { config: { rateLimit: false } }, async (req, reply) => {
    const rail = railByName('stripe') as StripeRail | undefined;
    if (!rail?.configured()) return reply.code(503).send({ error: 'stripe_not_configured' });
    const sig = req.headers['stripe-signature'];
    let event: Stripe.Event;
    try {
      event = rail.verifyEvent(req.body as Buffer, Array.isArray(sig) ? sig[0] : (sig ?? ''));
    } catch {
      return reply.code(400).send({ error: 'bad_signature' });
    }
    if (event.livemode !== rail.livemode) return { received: true, ignored: 'mode_mismatch' }; // test never touches live
    return apply(req, reply, 'stripe', event.id, event.type, async () => (await applyRemixEvent(rail, event)) ?? applyStripeEvent(engine, rail, event));
  });

  // Verifying a PayPal webhook costs a call to PayPal with the maintainer's credentials, so junk is
  // turned away first (security M7): a limit per address, PayPal's own certificate host, a recent
  // transmission time, a known algorithm, and events already applied skipped without a call.
  app.post('/api/webhooks/paypal', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    const rail = railByName('paypal') as PaypalRail | undefined;
    if (!rail?.configured()) return reply.code(503).send({ error: 'paypal_not_configured' });
    const raw = String(req.body ?? '');
    let event: { id?: string; event_type?: string; resource?: unknown };
    try {
      event = JSON.parse(raw);
    } catch {
      return reply.code(400).send({ error: 'bad_json' });
    }
    const h = req.headers as PaypalWebhookHeaders;
    let certHost = '';
    try {
      const u = new URL(String(h['paypal-cert-url'] ?? ''));
      certHost = u.protocol === 'https:' ? u.hostname : '';
    } catch {
      /* not a URL */
    }
    const sentAt = Date.parse(String(h['paypal-transmission-time'] ?? ''));
    if (!/(^|\.)paypal\.com$/.test(certHost) || !(Math.abs(Date.now() - sentAt) < 15 * 60_000) || h['paypal-auth-algo'] !== 'SHA256withRSA' || !event.id) {
      return reply.code(400).send({ error: 'bad_signature' });
    }
    if (sqliteStore.seenEvent(event.id)) return { received: true, duplicate: true };
    const valid = await rail.verifyWebhook(h, raw).catch((err) => {
      req.log.error({ err }, 'paypal webhook verification call failed');
      return null;
    });
    if (valid === null) return reply.code(503).send({ error: 'verification_unavailable' }); // PayPal retries
    if (!valid) return reply.code(400).send({ error: 'bad_signature' });
    return apply(req, reply, 'paypal', event.id, event.event_type ?? 'unknown', () => applyPaypalEvent(engine, rail, event));
  });
}
