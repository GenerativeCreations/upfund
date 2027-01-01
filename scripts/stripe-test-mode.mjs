// The money loop against the REAL Stripe, with a test key and pretend cards, in a real browser. Everything
// else in scripts/ talks to the fake Stripe; this is the one that finds where the fake is wrong.
//
//   A free test account that needs no sign-up and lasts 7 days: npx @stripe/cli sandbox create --email you@example.com
//   export STRIPE_SECRET_KEY=<its secret_key> STRIPE_WEBHOOK_SECRET=whsec_$(openssl rand -hex 24)
//   export E2E_BOOTSTRAP=$(openssl rand -hex 24)
//   UPFUND_DB_PATH=/tmp/stripe.sqlite PORT=4417 PUBLIC_URL=http://localhost:4417 RATE_LIMIT_MAX=5000 \
//     RELAY_RANGES_URL=off UPFUND_BOOTSTRAP_TOKEN=$E2E_BOOTSTRAP pnpm start      # a fresh, empty database
//   node scripts/stripe-test-mode.mjs http://localhost:4417 <shots-dir>
//
// Stripe can't reach this machine, so the script reads the account's events and hands each one to the
// webhook address, signed as Stripe signs them: the same bodies, in the account's own API version.
// Not covered: a bank that asks "is it you?" (card 4000 0027 6000 3184); try that one by hand,
// and pay on the pay link's page, which this only opens. Amazon Pay's button is drawn by Amazon's own
// script, so try that by hand too.
// It refuses a live key. CHROME_PATH may point at a Chromium binary.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

const [BASE, SHOTS] = process.argv.slice(2);
const { STRIPE_SECRET_KEY: KEY, STRIPE_WEBHOOK_SECRET: HOOK, E2E_BOOTSTRAP: BOOTSTRAP } = process.env;
assert.ok(BASE && SHOTS && KEY && HOOK && BOOTSTRAP, 'usage: see the header of this script');
assert.match(KEY, /_test_/, 'this script only takes a test key');
const log = (...a) => console.log('•', ...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function stripe(method, path, form) {
  const r = await fetch(`https://api.stripe.com/v1/${path}`, { method, headers: { authorization: `Bearer ${KEY}`, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) }, body: form ? new URLSearchParams(form) : undefined });
  const j = await r.json();
  if (!r.ok) throw new Error(`stripe ${method} ${path}: ${j.error?.message}`);
  return j;
}

// Events, oldest first, each delivered until Upfund accepts it.
const since = Math.floor(Date.now() / 1000) - 5;
const delivered = new Set();
let relaying = true;
async function relayOnce() {
  const { data } = await stripe('GET', `events?limit=100&created[gte]=${since}`);
  for (const event of data.reverse()) {
    if (delivered.has(event.id)) continue;
    const body = JSON.stringify(event), t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', HOOK).update(`${t}.${body}`).digest('hex');
    const r = await fetch(`${BASE}/api/webhooks/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${v1}` }, body });
    const said = await r.json();
    if (r.ok) delivered.add(event.id);
    if (!r.ok || !/ignored|unhandled/.test(JSON.stringify(said))) log(`  stripe event ${event.type} (${event.api_version}): ${r.status} ${JSON.stringify(said)}`);
  }
}
const relay = (async () => {
  while (relaying) {
    await relayOnce().catch((e) => log('relay:', e.message));
    await wait(1500);
  }
})();

const browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 }, locale: 'en-US' });
const page = await ctx.newPage();
const shot = (p, name) => p.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
const owner = async (method, path, body) => {
  const r = await page.request.fetch(BASE + path, { method, ...(body ? { data: body } : {}) });
  const json = await r.json().catch(() => ({}));
  assert.ok(r.ok(), `${method} ${path}: ${r.status()} ${JSON.stringify(json)}`);
  return json;
};
const item = async () => (await (await fetch(`${BASE}/api/projects/paid-test`)).json()).features[0];
const pledge = async (id) => (await (await fetch(`${BASE}/api/pledges/${id}`)).json()).pledge;
async function until(what, ok, seconds = 45) {
  for (let i = 0; i < seconds; i++) {
    const v = await ok();
    if (v) return v;
    await wait(1000);
  }
  throw new Error(`waited ${seconds} s for: ${what}`);
}

try {
  // 1. The maintainer signs in, makes a board and prices one item.
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await page.goto(`${BASE}/admin/approve`);
  await page.fill('#enrol-form input[name=secret]', BOOTSTRAP);
  await page.click('#enrol-form button[type=submit]');
  await page.click('#codes-done');
  await page.click('#signin-btn');
  await page.waitForSelector('#queue:not([hidden])');
  const approve = async (r) => {
    if (r.status !== 'approval_required') return;
    await page.goto(`${BASE}/admin/approve?id=${r.approval.id}`);
    await page.click('#detail button:has-text("Approve")');
    await page.waitForSelector('text=Approved and done.');
  };
  await owner('POST', '/v1/projects', { slug: 'paid-test', name: 'Paid test' });
  await approve(await owner('POST', '/v1/projects/paid-test/items', { title: 'Export to EPUB' }));
  const id = (await item()).id;
  await approve(await owner('POST', `/v1/items/${id}/accept`, { goalUsd: 50 }));
  log('board made, one item priced at $50');

  // 2. People pledge on Stripe's own page.
  // `how` is a card number, or the name of a wallet as Stripe's page shows it.
  async function save(dollars, how, name) {
    const wallet = !/^\d+$/.test(how), label = wallet ? how : 'Card';
    const p = await ctx.newPage();
    p.on('dialog', (d) => d.accept());
    await p.goto(`${BASE}/r/${id}`);
    await p.fill('input[name=amount]', String(dollars));
    await p.click('.pledge button[data-rail=""]');
    await p.waitForURL(/checkout\.stripe\.com/);
    // Stripe draws its form in a frame of its own.
    const form = await until("Stripe's form", async () => {
      for (const f of p.frames()) if (await f.getByText(label, { exact: true }).first().isVisible().catch(() => false)) return f;
    });
    await form.getByText(label, { exact: true }).first().click();
    await form.fill('[name=email]', `${name}@example.com`);
    if (!wallet) {
    await form.fill('[name=number]', how);
    await form.fill('[name=expiry]', '12 / 34');
    await form.fill('[name=cvc]', '123');
    await form.fill('[name=name]', name);
    await form.selectOption('[name=country]', 'US');
    await form.fill('[name=postalCode]', '94107');
    const link = form.locator('[name=linkOptIn]'); // Stripe's own wallet: not part of this
    if (await link.isChecked().catch(() => false)) await link.uncheck({ force: true });
    }
    await p.screenshot({ path: `${SHOTS}/${name}-1-checkout.png` });
    await form.locator('button[type=submit]').first().click();
    if (wallet) {
      // Stripe's stand-in for the wallet's own app; Cash App's is a pretend phone scan, in a new tab.
      await until("the wallet's page", async () => {
        for (const q of ctx.pages()) for (const f of q.frames()) {
          const go = f.getByText(/simulate scan|authorize test/i).first();
          if (!(await go.isVisible().catch(() => false))) continue;
          const last = /authorize/i.test(await go.innerText());
          await go.click();
          if (last) return q === p || (await wait(1500), await q.close(), true);
        }
      });
    }
    await p.waitForURL(/\/pledge\/done/, { timeout: 60_000 });
    await p.waitForSelector('text=Nothing has been charged', { timeout: 60_000 });
    await shot(p, `${name}-2-saved`);
    const pledgeId = new URL(p.url()).searchParams.get('pledge');
    log(`${name}: $${dollars} saved on Stripe's page, ${wallet ? how : `card ending ${how.slice(-4)}`}`);
    return { p, id: pledgeId, name };
  }
  const paid = await save(25, '4242424242424242', 'paid');
  const quits = await save(5, '4242424242424242', 'quits');
  const cashapp = await save(6, 'Cash App Pay', 'cashapp');
  const declined = await save(10, '4000000000000341', 'declined');

  await quits.p.click('#manage');
  await quits.p.click('text=Cancel my pledge');
  await quits.p.waitForSelector('text=Released. Nothing was charged');
  log('quits: cancelled from their own link, nothing charged');
  assert.equal((await item()).pledged_cents, 4100);
  assert.equal((await stripe('GET', `payment_intents?limit=10&created[gte]=${since}`)).data.length, 0, 'nothing is charged before it ships');

  // 3. It ships. After the undo window each card is charged once.
  await approve(await owner('POST', `/v1/items/${id}/ship`, { url: 'https://github.com/example/example/releases/tag/v1' }));
  const later = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
  await owner('POST', '/v1/sweep', { now: later(61) });
  await until('the good card to be charged', async () => (await pledge(paid.id)).status === 'collected');
  log('paid: charged $25 once');
  await until('Cash App Pay to be charged', async () => (await pledge(cashapp.id)).status === 'collected');
  log('cashapp: charged after it shipped, with nobody there');
  await until('the declined card to get a pay link', async () => (await pledge(declined.id)).status === 'action_required');
  await owner('POST', '/v1/sweep', { now: later(62) });
  const charges = (await stripe('GET', `payment_intents?limit=20&created[gte]=${since}`)).data.filter((x) => x.metadata.pledge_id);
  assert.equal(charges.filter((x) => x.metadata.pledge_id === paid.id).length, 1, 'a second sweep charges nobody again');
  assert.equal(charges.filter((x) => x.metadata.pledge_id === quits.id).length, 0, 'the cancelled pledge is never charged');

  // 4. That one gets a pay link instead, and its invoice is paid with a card that works.
  const links = (await owner('GET', '/v1/audit')).result.pledges;
  declined.url = links.find((l) => l.id === declined.id).pay_link_url;
  assert.match(declined.url ?? '', /^https:\/\/invoice\.stripe\.com\//);
  const { p } = declined;
  await p.goto(declined.url);
  await p.waitForLoadState('networkidle').catch(() => {});
  await wait(4000);
  await p.screenshot({ path: `${SHOTS}/declined-3-pay-link.png` });
  // Stripe's invoice page is its own; paying the invoice through the API makes the same events.
  const invoices = (await stripe('GET', `invoices?limit=20&created[gte]=${since}`)).data;
  const invoice = invoices.find((v) => v.metadata.pledge_id === declined.id);
  const card = await stripe('POST', 'payment_methods', { type: 'card', 'card[token]': 'tok_visa' });
  await stripe('POST', `payment_methods/${card.id}/attach`, { customer: invoice.customer });
  await stripe('POST', `invoices/${invoice.id}/pay`, { payment_method: card.id });
  await until('the paid link to count', async () => (await pledge(declined.id)).status === 'collected');
  log('declined: got a pay link; its invoice, paid through the API, counts');
  assert.equal((await item()).collected_cents, 4100);

  // 5. The money goes back.
  const payment = charges.find((x) => x.metadata.pledge_id === paid.id);
  await stripe('POST', 'refunds', { payment_intent: payment.id });
  await until('the refund', async () => (await pledge(paid.id)).status === 'refunded');
  assert.equal((await item()).collected_cents, 1600, 'the refund leaves the total');
  log('paid: refunded at Stripe, and Upfund says so');
  const audit = (await owner('GET', '/v1/audit')).result;
  assert.equal(audit.ok, true, JSON.stringify(audit.problems));
  await page.goto(`${BASE}/admin#/paid-test/money`);
  await page.waitForSelector('text=Refunded', { timeout: 10_000 }).catch(() => log('(no "Refunded" on the Money page)'));
  await wait(1500);
  await shot(page, 'money');
  log('Upfund\'s own check of its records against the rules: ok');
} catch (e) {
  for (const [n, p] of ctx.pages().entries()) await p.screenshot({ path: `${SHOTS}/failed-${n}.png` }).catch(() => {});
  console.error(e);
  process.exitCode = 1;
} finally {
  relaying = false;
  await relay;
  await browser.close();
}
