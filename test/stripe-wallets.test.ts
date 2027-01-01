import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStripeRail } from '../src/rails/stripe';
import { startFakeStripe } from '../src/dev/fake-stripe';

// Which ways to pay the REAL Stripe rail offers on the page that saves one, against the dev fake.
async function offered(methodsOff: string[], cardOnly = false) {
  const fake = await startFakeStripe({ webhookSecret: 'whsec_w', deliver: async () => 200, methodsOff });
  try {
    const rail = createStripeRail({ secretKey: 'sk_test_w', webhookSecret: 'whsec_w', api: { host: '127.0.0.1', port: fake.port, protocol: 'http' } });
    const r = await rail.save.start({ pledgeId: 'w-1', amountCents: 2000, featureTitle: 'X', consentText: 'terms', successUrl: 'http://localhost/ok', cancelUrl: 'http://localhost/no', cardOnly });
    assert.equal(fake.state.sessions.size, 1, 'one page, however many were refused');
    return fake.state.sessions.get(r.checkoutRef)!.payment_method_types;
  } finally {
    await fake.close();
  }
}

test('a pledge can be saved by card, Cash App Pay or Amazon Pay', async () => {
  assert.deepEqual(await offered([]), ['card', 'cashapp', 'amazon_pay']);
});
test('one switched off in Stripe is left out, and the others stay', async () => {
  assert.deepEqual(await offered(['cashapp']), ['card', 'amazon_pay']);
  assert.deepEqual(await offered(['cashapp', 'amazon_pay']), ['card']);
});
test('with cards themselves refused, pledging fails instead of looping', async () => {
  await assert.rejects(offered(['card', 'cashapp', 'amazon_pay']));
});
test('a match offer, whose terms say "this card", takes only a card', async () => {
  assert.deepEqual(await offered([], true), ['card']);
});
