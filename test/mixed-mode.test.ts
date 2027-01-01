import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { body, createTestApp, type TestApp } from './helpers';

// A Stripe TEST key next to a LIVE PayPal account would mix test pledges into a real board.
// The server refuses to take pledges at all until the modes match.
let ctx: TestApp;
before(async () => {
  ctx = await createTestApp({
    env: {
      STRIPE_SECRET_KEY: 'sk_test_mixed',
      STRIPE_WEBHOOK_SECRET: 'whsec_mixed',
      PAYPAL_CLIENT_ID: 'x',
      PAYPAL_SECRET: 'y',
      PAYPAL_WEBHOOK_ID: 'WH',
      PAYPAL_ENV: 'live',
      UPFUND_ALLOW_LIVE_PAYPAL: '1',
    },
  });
});
after(async () => {
  for (const k of ['STRIPE_WEBHOOK_SECRET', 'PAYPAL_WEBHOOK_ID', 'PAYPAL_ENV', 'UPFUND_ALLOW_LIVE_PAYPAL']) delete process.env[k];
  await ctx.close();
});

test('test and live rails side by side: pledges are off', async () => {
  const h = body<{ pledges: { enabled: boolean; rails: unknown[] } }>(await ctx.app.inject({ method: 'GET', url: '/api/health' }));
  assert.equal(h.pledges.enabled, false);
  assert.deepEqual(h.pledges.rails, []);
});

test('either one alone turns pledges on: it was the mix that turned them off, not an environment nobody read', async () => {
  const { clearRails, configuredRails, registerRailsFromEnv } = await import('../src/rails');
  const alone = (clear: string) => {
    const saved = process.env[clear];
    delete process.env[clear];
    clearRails();
    registerRailsFromEnv(ctx.app.log);
    process.env[clear] = saved;
    return configuredRails().map((r) => `${r.name}:${r.testMode() ? 'test' : 'live'}`);
  };
  assert.deepEqual(alone('PAYPAL_CLIENT_ID'), ['stripe:test']);
  assert.deepEqual(alone('STRIPE_SECRET_KEY'), ['paypal:live']);
  clearRails();
});
