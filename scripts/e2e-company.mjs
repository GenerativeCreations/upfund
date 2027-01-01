// Loopback end-to-end run of company promises (pay by invoice if it ships), through the real pages
// in a browser with a virtual passkey, against a running upfund with the dev fake Stripe.
//
//   export E2E_TRIAGE=$(openssl rand -hex 24) E2E_BOOTSTRAP=$(openssl rand -hex 24)
//   UPFUND_DB_PATH=<scratch>/e2e.sqlite PORT=4700 FAKE_STRIPE_PORT=4701 PUBLIC_URL=http://localhost:4700 RATE_LIMIT_MAX=5000 \
//     RELAY_RANGES_URL=off UPFUND_TRIAGE_TOKEN=$E2E_TRIAGE UPFUND_BOOTSTRAP_TOKEN=$E2E_BOOTSTRAP pnpm start
//   CHROME_PATH=<chrome-headless-shell> node scripts/e2e-company.mjs http://localhost:4700 http://127.0.0.1:4701 <shots-dir>
//
// The flow: a company promises → the maintainer accepts it with the passkey → the board shows
// "promised, not yet paid" and the bar is unchanged → ship → nothing inside the undo window → the
// window closes → exactly one invoice on the fake rail → invoice.paid → collected, and "Paid for by"
// appears only now. Then: decline, expiry, undo, and an invoice never paid (unpaid, still open).
// Fresh, empty database. Every name, email and number here is made up.

import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const [BASE, FAKE, SHOTS] = process.argv.slice(2);
const TRIAGE = process.env.E2E_TRIAGE;
const BOOTSTRAP = process.env.E2E_BOOTSTRAP;
assert.ok(BASE && FAKE && SHOTS && TRIAGE && BOOTSTRAP, 'usage: see the header of this script');
const SLUG = 'northwind';
const log = (...a) => console.log('•', ...a);
const COMPANY = { name: 'Example Robotics GmbH', email: 'ap@example-robotics.test', po: 'PO-2026-0417', tax: 'DE 123 456 789', shown: 'Example Robotics' };
const MIN = 60_000;
const DAY = 86_400_000;

const agent = async (method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), authorization: `Bearer ${TRIAGE}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const board = async () => (await (await fetch(`${BASE}/api/projects/${SLUG}`)).json()).features;
const byId = async (id) => (await board()).find((f) => f.id === id);
const fakeState = async () => (await fetch(`${FAKE}/_state`)).json();
const invoicesFor = async (pledgeId) => (await fakeState()).invoices.filter((i) => i.metadata?.pledge_id === pledgeId);
const settle = () => new Promise((r) => setTimeout(r, 500));

const browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
const page = await ctx.newPage();
page.on('dialog', (d) => d.accept());
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const owner = async (method, path, body) => {
  const r = await page.request.fetch(BASE + path, { method, ...(body ? { data: body } : {}) });
  return { status: r.status(), json: await r.json().catch(() => ({})) };
};

const cdp = await ctx.newCDPSession(page);
await cdp.send('WebAuthn.enable');
await cdp.send('WebAuthn.addVirtualAuthenticator', {
  options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
});

await page.goto(`${BASE}/admin/approve`);
await page.waitForSelector('#enrol:not([hidden])');
await page.fill('#enrol-form input[name=secret]', BOOTSTRAP);
await page.click('#enrol-form button[type=submit]');
await page.waitForSelector('#codes:not([hidden])');
await page.click('#codes-done');
await page.click('#signin-btn');
await page.waitForSelector('#queue:not([hidden])');
assert.equal((await owner('GET', '/v1/projects')).json.result.projects.length, 0, 'a new server starts empty');
assert.equal((await owner('POST', '/v1/projects', { slug: SLUG, name: 'Northwind Editor' })).status, 200);
log('passkey enrolled (virtual authenticator), signed in, empty server, board created');

async function approveInPage(approvalId, shot) {
  await page.goto(`${BASE}/admin/approve?id=${approvalId}`);
  await page.waitForSelector('#detail:not([hidden]) button');
  if (shot) await page.screenshot({ path: `${SHOTS}/${shot}`, fullPage: true });
  await page.click('#detail button:has-text("Approve")');
  await page.waitForSelector('text=Approved and done.');
}
/** The maintainer asks for something that waits for approval, then approves it in the page. */
async function ownerApproves(path, body, tier = 'passkey', shot) {
  const r = await owner('POST', path, body);
  assert.equal(r.status, 202, `${path}: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.approval.tier, tier, `${path} is ${tier}-tier`);
  await approveInPage(r.json.approval.id, shot);
  return r.json.approval.id;
}
async function pricedItem(title, goalUsd, days) {
  const made = await owner('POST', `/v1/projects/${SLUG}/items`, { title });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  const id = made.json.result.item.id;
  await ownerApproves(`/v1/items/${id}/accept`, { goalUsd, ...(days ? { days } : {}) });
  return id;
}
/** A company promise through the public route (the form posts the same body). */
async function promiseVia(id, cents, recognize = false) {
  const r = await fetch(`${BASE}/api/features/${id}/company-pledge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ amount_cents: cents, name: COMPANY.name, email: COMPANY.email, po_number: COMPANY.po, recognize }),
  });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  return j.pledge_id;
}
const pledgeStatus = async (id) => (await (await fetch(`${BASE}/api/pledges/${id}`)).json()).pledge.status;

// 0. Company pledges are off by default: the maintainer turns them on in Funding, with the passkey.
const main = await pricedItem('Offline sync', 2000);
assert.equal((await fetch(`${BASE}/r/${main}`).then((r) => r.text())).includes('company-pledge'), false, 'off by default');
{
  const revision = (await owner('GET', `/v1/projects/${SLUG}/config`)).json.result.revision;
  await ownerApproves(`/v1/projects/${SLUG}/config/funding`, { revision, changes: { companyPledges: true } });
}
log('company pledges were off by default; turned on in Funding with the passkey');

// 1. A company promises on the item page's form. Nothing shows until the maintainer accepts it.
const visitor = await ctx.newPage();
visitor.on('pageerror', (e) => errors.push(e.message));
await visitor.goto(`${BASE}/r/${main}`);
await visitor.click('details.upf-company summary');
const form = visitor.locator('#company-pledge');
await form.locator('input[name=amount]').fill('500');
await form.locator('input[name=name]').fill(COMPANY.name);
await form.locator('input[name=email]').fill(COMPANY.email);
await form.locator('input[name=po]').fill(COMPANY.po);
await form.locator('input[name=country]').fill('DE');
await form.locator('select[name=tax_type]').selectOption('eu_vat');
await form.locator('input[name=tax_value]').fill(COMPANY.tax);
await form.locator('input[name=recognize]').check();
await form.locator('input[name=recognition]').fill(COMPANY.shown);
await form.locator('button[type=submit]').click();
await visitor.waitForSelector('.upf-company-done:not([hidden])');
await visitor.screenshot({ path: `${SHOTS}/company-1-promise-form.png`, fullPage: true });
const manage = await visitor.locator('.upf-company-done a').getAttribute('href');
const promiseId = new URL(manage).searchParams.get('pledge');
assert.equal(await pledgeStatus(promiseId), 'promised');
assert.equal((await byId(main)).promised_cents, 0, 'not shown before the maintainer accepts');
assert.equal((await fakeState()).customers.length, 0, 'nothing at the provider');
log('company promised $500 on the item page (no card); not shown until accepted; nothing at the provider');

// The agent can't read the billing details.
assert.equal((await agent('GET', `/v1/projects/${SLUG}/company-promises`)).json.error, 'owner_only');

// 2. The maintainer sees it on the Money page (private details) and accepts it with the passkey.
await page.goto(`${BASE}/admin#/${SLUG}/money`);
await page.waitForSelector(`li[data-company="${promiseId}"]`);
await page.screenshot({ path: `${SHOTS}/company-2-money-panel.png`, fullPage: true });
await ownerApproves(`/v1/pledges/${promiseId}/accept-company`, { recognition: COMPANY.shown }, 'passkey', 'company-3-approve-accept.png');
let f = await byId(main);
assert.equal(f.promised_cents, 50_000);
assert.equal(f.pledged_cents, 0, 'a promise is never pledged money');
await visitor.goto(`${BASE}/r/${main}`);
const html = await visitor.content();
assert.match(html, /\+ \$500 promised by 1 company, invoiced only if it ships \(not yet paid\)/);
assert.match(html, /<progress class="bar" max="200000" value="0">/, 'the bar is unchanged');
assert.ok(!html.includes(COMPANY.shown), 'no "funded by" before payment');
await visitor.screenshot({ path: `${SHOTS}/company-4-promised-line.png`, fullPage: true });
log('accepted with the passkey: "promised, not yet paid" on its own line; the bar and pledged total unchanged');

// 3. Ship: nothing inside the undo window; the window closes; exactly one invoice.
await ownerApproves(`/v1/items/${main}/ship`, { url: 'https://github.com/example/northwind/releases/tag/v2.0.0' });
await settle();
assert.equal((await byId(main)).status, 'shipping');
assert.equal(await pledgeStatus(promiseId), 'promised');
assert.equal((await invoicesFor(promiseId)).length, 0, 'nothing invoiced inside the undo window');
await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 30 * MIN).toISOString() });
assert.equal((await invoicesFor(promiseId)).length, 0, 'still nothing, half way through the window');
await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 61 * MIN).toISOString() });
await settle();
let inv = await invoicesFor(promiseId);
assert.equal(inv.length, 1, 'exactly one invoice');
assert.equal(inv[0].status, 'open');
assert.deepEqual(inv[0].custom_fields, [{ name: 'PO number', value: COMPANY.po }]);
assert.equal(await pledgeStatus(promiseId), 'invoiced');
await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 62 * MIN).toISOString() });
assert.equal((await invoicesFor(promiseId)).length, 1, 'a second sweep makes no second invoice');
log('shipped: nothing invoiced in the undo window; after it, exactly one invoice (PO on it)');

// 4. The company pays on the hosted page: collected, and only now "Paid for by".
const payer = await ctx.newPage();
await payer.goto(`${FAKE}/invoice/${inv[0].id}`);
await payer.screenshot({ path: `${SHOTS}/company-5-hosted-invoice.png`, fullPage: true });
await payer.click('button[type=submit]');
await settle();
await payer.close();
assert.equal(await pledgeStatus(promiseId), 'collected');
f = await byId(main);
assert.equal(f.collected_cents, 50_000);
assert.deepEqual(f.funded_by, [COMPANY.shown]);
await visitor.goto(`${BASE}/r/${main}`);
assert.match(await visitor.content(), /Paid for by Example Robotics</);
await visitor.screenshot({ path: `${SHOTS}/company-6-funded-by.png`, fullPage: true });
for (const s of [COMPANY.name, COMPANY.email, COMPANY.po, 'DE123456789']) {
  assert.ok(!(await visitor.content()).includes(s), `the public page leaks ${s}`);
  assert.ok(!JSON.stringify(await board()).includes(s), `the board JSON leaks ${s}`);
}
log('invoice paid (invoice.paid): collected; "Paid for by Example Robotics" shows only now; no billing details public');

// 5. Decline: released, never invoiced.
{
  const id = await pricedItem('Plugin API', 1000);
  const p = await promiseVia(id, 30_000);
  await ownerApproves(`/v1/pledges/${p}/accept-company`, {});
  await ownerApproves(`/v1/items/${id}/decline`, { reason: 'Out of scope for now' });
  assert.equal(await pledgeStatus(p), 'released');
  assert.equal((await invoicesFor(p)).length, 0);
  log('decline: the accepted promise is released, never invoiced');
}

// 6. Undo: an undone ship invoices nobody.
const undoItem = await pricedItem('Dark mode', 1000);
const undoPromise = await promiseVia(undoItem, 30_000);
await ownerApproves(`/v1/pledges/${undoPromise}/accept-company`, {});
await ownerApproves(`/v1/items/${undoItem}/ship`, { url: 'https://github.com/example/northwind/releases/tag/v2.1.0' });
assert.equal((await owner('POST', `/v1/items/${undoItem}/undo-ship`, {})).status, 200);
await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 61 * MIN).toISOString() });
assert.equal(await pledgeStatus(undoPromise), 'promised');
assert.equal((await invoicesFor(undoPromise)).length, 0);
log('undo inside the window: nothing invoiced; the promise stands');

// 7. An invoice never paid: unpaid after due + grace, and still open at the provider.
{
  const id = await pricedItem('Spell check', 1000);
  const p = await promiseVia(id, 30_000);
  await ownerApproves(`/v1/pledges/${p}/accept-company`, {});
  await ownerApproves(`/v1/items/${id}/ship`, { url: 'https://github.com/example/northwind/releases/tag/v2.2.0' });
  await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 61 * MIN).toISOString() });
  assert.equal(await pledgeStatus(p), 'invoiced');
  await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 45 * DAY).toISOString() });
  assert.equal(await pledgeStatus(p), 'invoiced', 'past due, inside the grace: still invoiced');
  await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 61 * DAY).toISOString() });
  assert.equal(await pledgeStatus(p), 'unpaid');
  const i = await invoicesFor(p);
  assert.equal(i.length, 1);
  assert.equal(i[0].status, 'open', 'Upfund never voids it');
  log('never paid: shows unpaid after 30 + 30 days; the invoice stays open');
}

// 8. Expiry: the deadline passes (the undo item's 90 days); its promise is released, never invoiced.
await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 91 * DAY).toISOString() });
assert.equal((await byId(undoItem)).status, 'expired');
assert.equal(await pledgeStatus(undoPromise), 'released');
assert.equal((await invoicesFor(undoPromise)).length, 0);
log('expiry: the promise is released, never invoiced');

const audit = await owner('GET', '/v1/audit');
assert.equal(audit.json.result.ok, true, JSON.stringify(audit.json.result.problems));
assert.deepEqual(errors, [], 'no page errors');
log('audit OK; no page errors');
await browser.close();
