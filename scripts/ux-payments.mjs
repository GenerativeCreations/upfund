// The Payments page in a browser, against the dev fake Stripe: a key that lacks a permission, then a
// good one turned on with a (virtual) passkey, changed state shown, then disconnected.
//
//   export E2E_BOOTSTRAP=$(openssl rand -hex 24)
//   UPFUND_DB_PATH=/tmp/pay.sqlite PORT=4427 FAKE_STRIPE_PORT=4428 UPFUND_STRIPE_API=http://127.0.0.1:4428 PUBLIC_URL=http://localhost:4427 \
//     UPFUND_WEBHOOK_URL=https://upfund.example UPFUND_SECRET=$(openssl rand -hex 32) RELAY_RANGES_URL=off UPFUND_BOOTSTRAP_TOKEN=$E2E_BOOTSTRAP pnpm start
//   node scripts/ux-payments.mjs http://localhost:4427 <shots-dir>
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

const [BASE, SHOTS] = process.argv.slice(2);
assert.ok(BASE && SHOTS && process.env.E2E_BOOTSTRAP, 'usage: see the header of this script');
mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'dark' });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && !/status of 400/.test(m.text()) && errors.push(m.text()));
const cdp = await ctx.newCDPSession(page);
await cdp.send('WebAuthn.enable');
await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
/** This step at both sizes: the phone must not scroll sideways. */
const shot = async (name) => {
  for (const [width, height] of [[375, 780], [1280, 860]]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(150);
    assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0, `${name} overflows at ${width}`);
    await page.screenshot({ path: `${SHOTS}/${name}-${width}.png`, fullPage: true });
  }
};

// Signed out, the page sends you to the passkey and brings you back.
await page.goto(BASE + '/admin/payments');
await page.click('a:has-text("Sign in with your passkey")');
await page.fill('#enrol-secret', process.env.E2E_BOOTSTRAP);
await page.click('#enrol-form button[type=submit]');
await page.waitForSelector('#codes:not([hidden])');
await page.click('#codes-done');
await page.click('#signin-btn');
await page.waitForURL(/\/admin\/payments$/);
await page.waitForSelector('#pay-key');
await shot('1-start');

const check = async (key) => {
  await page.fill('#pay-key', key);
  await page.click('#pay-check');
};
await check('pk_test_0123456789');
await page.waitForSelector('text=That is the publishable key');
await check('rk_test_a_good_one_0123456');
await page.waitForSelector('#pay-on');
assert.equal(await page.inputValue('#pay-key'), '', 'the key leaves the page once it is checked');
await page.fill('#pay-merchant', 'Example Works Ltd');
await shot('2-checked');
await page.click('#pay-on');
await page.waitForURL(/\/admin\/approve\?id=/);
await page.waitForSelector('text=Take pledges through Stripe');
await shot('3-approve');
await page.click('button:has-text("Approve")');
await page.waitForURL(/\/admin\/payments$/); // the approval page brings you back
await page.waitForSelector('text=Stripe is on, with test money.');
await shot('4-on');
await page.click('#pay-change summary');
assert.ok(await page.isVisible('#pay-key'));
await page.click('#pay-off');
await page.waitForURL(/\/admin\/approve\?id=/);
await page.click('button:has-text("Approve")');
await page.waitForURL(/\/admin\/payments$/);
await page.waitForSelector('text=1. Make a key in Stripe');
assert.deepEqual(errors, []);
console.log('payments page: ok');
await browser.close();
