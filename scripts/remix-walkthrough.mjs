// One whole remix sale in a real browser, with a virtual passkey and the fake Stripe: two creators
// say where their money goes, the owner puts a remix up for sale, somebody buys it, and everyone in it
// is paid. Then the owner gives the money back.
//
//   UPFUND_DB_PATH=/tmp/remix.sqlite PORT=4417 FAKE_STRIPE_PORT=4418 PUBLIC_URL=http://localhost:4417 \
//     RELAY_RANGES_URL=off UPFUND_BOOTSTRAP_TOKEN=$E2E_BOOTSTRAP pnpm start      # a fresh, empty database
//   E2E_BOOTSTRAP=… node scripts/remix-walkthrough.mjs http://localhost:4417 <sheet.sale.json> <shots-dir>
//
// CHROME_PATH may point at a Chromium binary.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const [BASE, SHEET, SHOTS] = process.argv.slice(2);
assert.ok(BASE && SHEET && SHOTS && process.env.E2E_BOOTSTRAP, 'usage: see the header of this script');
const works = JSON.parse(readFileSync(SHEET, 'utf8')).works;
const browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const errors = [];
const visit = async (options = {}) => {
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 }, deviceScaleFactor: 2, ...options });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/status of 404/.test(m.text()) && errors.push(m.text()));
  return page;
};
let n = 0;
const shot = (page, name) => page.screenshot({ path: `${SHOTS}/${++n}-${name}.png`, fullPage: true });

const owner = await visit({ colorScheme: 'dark' });
const cdp = await owner.context().newCDPSession(owner);
await cdp.send('WebAuthn.enable');
await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
await owner.goto(BASE + '/admin/remixes');
await owner.click('text=Sign in with your passkey');
await owner.fill('#enrol-secret', process.env.E2E_BOOTSTRAP);
await owner.click('#enrol-form button[type=submit]');
await owner.click('#codes-done');
await owner.click('#signin-btn');
await owner.waitForSelector('text=Creators you can pay');

// 1. Everyone but the seller gets a link, and says where their money goes.
for (const w of works.slice(1)) {
  await owner.fill('[name=name]', w.creator);
  await owner.fill('[name=email]', `${w.creator.toLowerCase()}@example.com`);
  await owner.fill('[name=country]', 'us');
  await owner.click('text=Add this creator');
  await owner.waitForFunction((name) => document.querySelector('#payee-link')?.closest('.note').textContent.includes('to ' + name), w.creator);
  const creator = await visit();
  await creator.goto(await owner.textContent('#payee-link'));
  if (n === 0) await shot(creator, 'creator');
  await creator.click('text=Continue with Stripe');
  await creator.click('text=Use a pretend bank account');
  await creator.waitForSelector('text=You are ready');
  await creator.context().close();
}

// 2. The owner opens the sale with the file from Story Studio.
await owner.reload();
await owner.setInputFiles('#sheet-file', SHEET);
await owner.selectOption(`[name="pay-${works[0].work}"]`, 'owner');
await owner.fill('[name=price]', '100');
await owner.fill('[name=delivery]', 'https://example.com/the-film');
await shot(owner, 'sell');
const slug = await owner.inputValue('[name=slug]');
await owner.click('text=Put it up for sale');
await owner.waitForURL(/\/admin\/approve/);
await owner.waitForSelector('button:has-text("Approve")');
await shot(owner, 'approve');
await owner.click('button:has-text("Approve")');
await owner.waitForURL(/\/admin\/remixes$/);
await owner.waitForSelector('text=Nothing sold yet');

// 3. Somebody buys it, on a phone.
const buyer = await visit({ viewport: { width: 390, height: 800 }, isMobile: true });
await buyer.goto(`${BASE}/remix/${slug}`);
await shot(buyer, 'buy');
await buyer.click('button:has-text("Buy for")');
await buyer.waitForSelector('input[type=email]');
await buyer.fill('input[type=email]', 'dee@example.com');
await buyer.click('button:has-text("Pay")');
await buyer.waitForSelector('text=Thank you');
await shot(buyer, 'receipt');
assert.ok((await buyer.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, 'fits a phone');
await owner.reload();
await owner.waitForSelector('text=Paid $100');
await shot(owner, 'paid');
console.log(await owner.locator('.offer').innerText());

// 4. The money is given back in Stripe, so everyone's part is taken back.
const fake = process.env.FAKE_STRIPE ?? 'http://127.0.0.1:4418';
const state = await (await fetch(fake + '/_state')).json();
await fetch(fake + '/v1/refunds', { method: 'POST', body: new URLSearchParams({ payment_intent: state.payment_intents.at(-1).id }) });
await buyer.waitForTimeout(500);
await buyer.reload();
await buyer.waitForSelector('text=Your money was given back');
await owner.reload();
await owner.waitForSelector('text=taken back');
console.log(await owner.locator('.offer').innerText());
assert.deepEqual(errors, []);
await browser.close();
