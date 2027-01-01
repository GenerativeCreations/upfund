/**
 * The rails this process can take pledges on, registered from the environment at startup (or by
 * tests). Order is the default pick. Real money needs a separate, deliberate switch per provider.
 */
import { randomBytes } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { PledgeRail, RailSource } from '../core';
import { isProduction } from '../config';
import { startFakeStripe, type FakeStripe } from '../dev/fake-stripe';
import { createPaypalRail } from './paypal';
import { createStripeRail, isLiveKey } from './stripe';

export { applyStripeEvent, createStripeRail, type StripeRail } from './stripe';
export { applyPaypalEvent, createPaypalRail, type PaypalRail, type PaypalWebhookHeaders } from './paypal';

const rails: PledgeRail[] = [];

export function registerRail(rail: PledgeRail): void {
  const i = rails.findIndex((r) => r.name === rail.name);
  if (i >= 0) rails.splice(i, 1);
  rails.push(rail);
}

export const unregisterRail = (name: string) => void (railByName(name) && rails.splice(rails.findIndex((r) => r.name === name), 1));
export const clearRails = () => void (rails.length = 0);
export const railByName = (name: string) => rails.find((r) => r.name === name);
export const configuredRails = () => rails.filter((r) => r.configured());
export const pledgesEnabled = () => configuredRails().length > 0;

/** The registry as the engine sees it: a ready rail by name, or the first ready one. */
export const railSource: RailSource = {
  pick: (name) => (name ? configuredRails().find((r) => r.name === name) : configuredRails()[0]),
  byName: railByName,
};

const env = (name: string) => process.env[name]?.trim() || '';

/**
 * Stripe needs STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET (webhooks are the only way a pledge is
 * recorded); a live key also needs UPFUND_ALLOW_LIVE_STRIPE=1. PayPal needs PAYPAL_CLIENT_ID,
 * PAYPAL_SECRET and PAYPAL_WEBHOOK_ID; PAYPAL_ENV=live also needs UPFUND_ALLOW_LIVE_PAYPAL=1.
 * With no STRIPE_SECRET_KEY, `stored` adds the Stripe key the maintainer pasted on the Payments page.
 * Test and live rails side by side would mix test pledges into a real board: then pledges are off.
 */
export function registerRailsFromEnv(log: FastifyBaseLogger, stored?: () => unknown): void {
  const key = env('STRIPE_SECRET_KEY');
  if (key && isLiveKey(key) && env('UPFUND_ALLOW_LIVE_STRIPE') !== '1') log.error('STRIPE_SECRET_KEY is a LIVE key and UPFUND_ALLOW_LIVE_STRIPE is not 1: Stripe pledges are OFF.');
  else if (key && !env('STRIPE_WEBHOOK_SECRET')) log.warn('STRIPE_SECRET_KEY is set but STRIPE_WEBHOOK_SECRET is not: Stripe pledges are OFF.');
  else if (key) registerRail(createStripeRail({ secretKey: key, webhookSecret: env('STRIPE_WEBHOOK_SECRET') }));
  else {
    try {
      stored?.();
    } catch (err) {
      log.error({ err: String((err as Error).message) }, 'The Stripe key saved on the Payments page can\'t be read (did UPFUND_SECRET change?): Stripe pledges are OFF. Paste it again there.');
    }
  }

  const [clientId, secret, webhookId] = [env('PAYPAL_CLIENT_ID'), env('PAYPAL_SECRET'), env('PAYPAL_WEBHOOK_ID')];
  const ppEnv = env('PAYPAL_ENV') === 'live' ? 'live' : 'sandbox';
  if (clientId && secret) {
    if (ppEnv === 'live' && env('UPFUND_ALLOW_LIVE_PAYPAL') !== '1') log.error('PAYPAL_ENV=live and UPFUND_ALLOW_LIVE_PAYPAL is not 1: PayPal pledges are OFF.');
    else if (!webhookId) log.warn('PAYPAL_CLIENT_ID/SECRET are set but PAYPAL_WEBHOOK_ID is not: PayPal pledges are OFF.');
    else registerRail(createPaypalRail({ clientId, secret, webhookId, env: ppEnv, brandName: env('PLEDGE_MERCHANT_NAME') || undefined }));
  }

  if (new Set(configuredRails().map((r) => r.testMode())).size > 1) {
    log.error('Payment rails are configured in different modes (one test, one live): pledges are OFF until they match.');
    clearRails();
  }
}

/**
 * Dev-mock: with no Stripe key outside production, run the fake Stripe in-process and point a real
 * Stripe rail at it. Webhooks are POSTed back to this server, signed, like Stripe's.
 */
export async function startDevStripe(selfUrl: string, log: FastifyBaseLogger): Promise<FakeStripe | null> {
  if (isProduction() || env('STRIPE_SECRET_KEY') || railByName('stripe') || env('UPFUND_FAKE_STRIPE') === '0') return null;
  const webhookSecret = `whsec_fake_${randomBytes(16).toString('hex')}`;
  const fake = await startFakeStripe({
    webhookSecret,
    port: Number(process.env.FAKE_STRIPE_PORT) || 0,
    deliver: async (body, signature) =>
      (await fetch(`${selfUrl}/api/webhooks/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body })).status,
  });
  registerRail(createStripeRail({ secretKey: 'sk_test_fake_dev', webhookSecret, api: { host: '127.0.0.1', port: fake.port, protocol: 'http' }, label: 'stripe (dev fake)' }));
  log.info(`pledges: no STRIPE_SECRET_KEY, using the dev fake Stripe at ${fake.baseUrl} (no real money)`);
  return fake;
}
