import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyBaseLogger } from 'fastify';
import { clearRails, configuredRails, pledgesEnabled, registerRailsFromEnv, startDevStripe } from '../src/rails';

// The switches between a server and real money: a live key alone never turns pledges on, and the
// fake Stripe never runs where real people are. The keys below are made up; nothing is called.
const VARS = [
  'NODE_ENV', 'PUBLIC_URL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'UPFUND_ALLOW_LIVE_STRIPE', 'UPFUND_FAKE_STRIPE', 'FAKE_STRIPE_PORT',
  'PAYPAL_CLIENT_ID', 'PAYPAL_SECRET', 'PAYPAL_WEBHOOK_ID', 'PAYPAL_ENV', 'UPFUND_ALLOW_LIVE_PAYPAL',
];
const saved = new Map(VARS.map((k) => [k, process.env[k]]));
const clearEnv = () => VARS.forEach((k) => delete process.env[k]);

let errors: string[] = [];
const log = { info() {}, warn() {}, error: (m: string) => void errors.push(m) } as unknown as FastifyBaseLogger;
const railsWith = (env: Record<string, string>) => {
  Object.assign(process.env, env);
  registerRailsFromEnv(log);
  return configuredRails().map((r) => `${r.name}:${r.testMode() ? 'test' : 'live'}`);
};

beforeEach(() => {
  clearEnv();
  clearRails();
  errors = [];
});
afterEach(() => {
  clearEnv();
  clearRails();
  for (const [k, v] of saved) if (v !== undefined) process.env[k] = v;
});

const STRIPE = { STRIPE_WEBHOOK_SECRET: 'whsec_made_up' };
const PAYPAL = { PAYPAL_CLIENT_ID: 'x', PAYPAL_SECRET: 'y', PAYPAL_WEBHOOK_ID: 'WH' };

for (const key of ['sk_live_made_up', 'rk_live_made_up']) {
  test(`a live Stripe key (${key.slice(0, 7)}) is refused without its switch`, () => {
    assert.deepEqual(railsWith({ ...STRIPE, STRIPE_SECRET_KEY: key }), []);
    assert.equal(pledgesEnabled(), false);
    assert.match(errors.join(), /LIVE key/);
  });
  test(`a live Stripe key (${key.slice(0, 7)}) is refused unless the switch is exactly 1`, () => {
    assert.deepEqual(railsWith({ ...STRIPE, STRIPE_SECRET_KEY: key, UPFUND_ALLOW_LIVE_STRIPE: 'true' }), []);
  });
}

test('a live Stripe key with the switch, and a test key without it, turn pledges on', () => {
  assert.deepEqual(railsWith({ ...STRIPE, STRIPE_SECRET_KEY: 'rk_live_made_up', UPFUND_ALLOW_LIVE_STRIPE: '1' }), ['stripe:live']);
  clearRails();
  delete process.env.UPFUND_ALLOW_LIVE_STRIPE;
  assert.deepEqual(railsWith({ ...STRIPE, STRIPE_SECRET_KEY: 'rk_test_made_up' }), ['stripe:test']);
});

test('a Stripe key without its webhook secret leaves pledges off', () => {
  assert.deepEqual(railsWith({ STRIPE_SECRET_KEY: 'rk_test_made_up' }), []);
});

test('live PayPal is refused without its switch; the sandbox is not', () => {
  assert.deepEqual(railsWith({ ...PAYPAL, PAYPAL_ENV: 'live' }), []);
  assert.match(errors.join(), /PAYPAL_ENV=live/);
  assert.deepEqual(railsWith({ PAYPAL_ENV: 'sandbox' }), ['paypal:test']);
});

test('the fake Stripe never starts in production', async () => {
  for (const env of [{ NODE_ENV: 'production' }, { PUBLIC_URL: 'https://fund.example.test' }]) {
    clearEnv();
    Object.assign(process.env, env);
    const fake = await startDevStripe('http://127.0.0.1:9', log);
    await fake?.close();
    assert.equal(fake, null, JSON.stringify(env));
    assert.equal(pledgesEnabled(), false);
  }
});

test('the fake Stripe does start in development (so the check above can fail)', async () => {
  const fake = await startDevStripe('http://127.0.0.1:9', log);
  assert.ok(fake);
  await fake.close();
});
