// Loopback end-to-end run of match offers ("a match"), through the real pages in a browser with a
// virtual passkey, against a running upfund with the dev fake Stripe. Same setup as
// scripts/e2e-company.mjs:
//
//   export E2E_TRIAGE=$(openssl rand -hex 24) E2E_BOOTSTRAP=$(openssl rand -hex 24)
//   UPFUND_DB_PATH=<scratch>/e2e.sqlite PORT=4700 FAKE_STRIPE_PORT=4701 PUBLIC_URL=http://localhost:4700 RATE_LIMIT_MAX=5000 \
//     RELAY_RANGES_URL=off UPFUND_TRIAGE_TOKEN=$E2E_TRIAGE UPFUND_BOOTSTRAP_TOKEN=$E2E_BOOTSTRAP pnpm start
//   CHROME_PATH=<chrome-headless-shell> node scripts/e2e-matching.mjs http://localhost:4700 http://127.0.0.1:4701 <shots-dir>
//
// The flow: matching is off until turned on (passkey) → a sponsor offers a match on the item page
// and saves a card on the provider's page → the maintainer accepts it with the passkey, approving
// the sponsor's name → the "matched by" line appears → small pledges come in (one whose card will
// fail) → the item ships, the undo window passes, the pledges are collected → exactly one match
// charge, for the right amount, within the caps, never counting the failed pledge. Then: a match
// that runs out across two items, a sponsor withdrawing (funders told), a sponsor and a maintainer
// withdrawing AFTER an item shipped (P4: the page says the match is still owed, and it is charged),
// and an item that expires.
// Fresh, empty database. Every name, email and number here is made up.

import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const [BASE, FAKE, SHOTS] = process.argv.slice(2);
const BOOTSTRAP = process.env.E2E_BOOTSTRAP;
assert.ok(BASE && FAKE && SHOTS && BOOTSTRAP, 'usage: see the header of this script');
const SLUG = 'lumen';
const log = (...a) => console.log('•', ...a);
const SPONSOR = { email: 'oss-fund@example-sponsor.test', words: 'Example Sponsor Fund' };
const MIN = 60_000;
const DAY = 86_400_000;

const board = async () => (await (await fetch(`${BASE}/api/projects/${SLUG}`)).json()).features;
const byId = async (id) => (await board()).find((f) => f.id === id);
const fakeState = async () => (await fetch(`${FAKE}/_state`)).json();
const settle = () => new Promise((r) => setTimeout(r, 600));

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
assert.equal((await owner('POST', '/v1/projects', { slug: SLUG, name: 'Lumen Notes' })).status, 200);
log('passkey enrolled (virtual authenticator), signed in, empty server, board created');

async function approveInPage(approvalId, shot) {
  await page.goto(`${BASE}/admin/approve?id=${approvalId}`);
  await page.waitForSelector('#detail:not([hidden]) button');
  if (shot) await page.screenshot({ path: `${SHOTS}/${shot}`, fullPage: true });
  await page.click('#detail button:has-text("Approve")');
  await page.waitForSelector('text=Approved and done.');
}
async function ownerApproves(path, body, tier = 'passkey', shot) {
  const r = await owner('POST', path, body);
  assert.equal(r.status, 202, `${path}: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.approval.tier, tier, `${path} is ${tier}-tier`);
  await approveInPage(r.json.approval.id, shot);
}
async function pricedItem(title, goalUsd, days) {
  const made = await owner('POST', `/v1/projects/${SLUG}/items`, { title });
  const id = made.json.result.item.id;
  await ownerApproves(`/v1/items/${id}/accept`, { goalUsd, ...(days ? { days } : {}) });
  return id;
}
/** A visitor pledges on the board and saves a card on the provider's page (a behavior: ok | decline). */
async function pledgeVia(id, dollars, behavior = 'ok') {
  const r = await fetch(`${BASE}/api/features/${id}/pledge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ amount_cents: dollars * 100 }) });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  const res = await fetch(j.checkout_url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: 'backer@example.test', behavior, action: 'save' }), redirect: 'manual' });
  assert.equal(res.status, 303);
  await settle();
  return j.pledge_id;
}
/** A sponsor offers a match through the API the form posts to, and saves its card. */
async function offerVia(body) {
  const post = () => fetch(`${BASE}/api/matches`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ collect_by: 'card', days: 30, ...body }) });
  let r = await post();
  if (r.status === 429) {
    // The offer route allows 5 a minute from one address; this run makes more than that.
    const wait = (Number(r.headers.get('retry-after')) || 60) + 1;
    log(`offer rate limit reached; waiting ${wait}s`);
    await new Promise((res) => setTimeout(res, wait * 1000));
    r = await post();
  }
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  const res = await fetch(j.checkout_url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: SPONSOR.email, behavior: 'ok', action: 'save' }), redirect: 'manual' });
  assert.equal(res.status, 303);
  await settle();
  return { id: j.pool_id, manage: j.manage_url };
}
const matchesOf = async (poolId) => (await owner('GET', `/v1/projects/${SLUG}/match-offers`)).json.result.pools.find((p) => p.id === poolId);
const intentsFor = async (pledgeId) => (await fakeState()).payment_intents.filter((i) => i.metadata?.pledge_id === pledgeId);

// 0. Matching is off by default; the maintainer turns it on in Funding, with the passkey.
const main = await pricedItem('Sync across devices', 500);
assert.equal((await fetch(`${BASE}/r/${main}`).then((r) => r.text())).includes('match-offer'), false, 'off by default');
{
  const revision = (await owner('GET', `/v1/projects/${SLUG}/config`)).json.result.revision;
  await ownerApproves(`/v1/projects/${SLUG}/config/funding`, { revision, changes: { matching: true } });
}
log('matching was off by default; turned on in Funding with the passkey');

// 1. A sponsor offers a match on the item page and saves a card on the provider's page.
const visitor = await ctx.newPage();
visitor.on('pageerror', (e) => errors.push(e.message));
await visitor.goto(`${BASE}/r/${main}`);
await visitor.click('details.upf-offer summary');
const form = visitor.locator('#match-offer');
await form.locator('select[name=ratio]').selectOption('100');
await form.locator('input[name=per]').fill('25');
await form.locator('input[name=cap]').fill('100');
await form.locator('input[name=days]').fill('30');
await form.locator('input[name=recognize]').check();
await form.locator('input[name=recognition]').fill(SPONSOR.words);
await visitor.screenshot({ path: `${SHOTS}/match-1-offer-form.png`, fullPage: true });
await form.locator('button[type=submit]').click();
await visitor.waitForURL(/\/checkout\/cs_test_/);
await visitor.fill('input[name=email]', SPONSOR.email);
await visitor.click('button[type=submit]');
await visitor.waitForURL(/\/match\/manage/);
await settle();
const offers = (await owner('GET', `/v1/projects/${SLUG}/match-offers`)).json.result.pools;
assert.equal(offers.length, 1);
const offer = offers[0];
assert.equal(offer.status, 'offered');
assert.ok(!(await fetch(`${BASE}/r/${main}`).then((r) => r.text())).includes('upf-match'), 'not shown before acceptance');
log('a sponsor offered $1 per $1, up to $25 of each pledge, up to $100, and saved a card; nothing shown yet');

// 2. The maintainer accepts it with the passkey, approving the sponsor's name in their own words.
await page.goto(`${BASE}/admin#/${SLUG}/money`);
await page.waitForSelector(`li[data-pool="${offer.id}"]`);
await page.screenshot({ path: `${SHOTS}/match-2-money-panel.png`, fullPage: true });
await ownerApproves(`/v1/matches/${offer.id}/accept`, { recognition: SPONSOR.words }, 'passkey', 'match-3-approve.png');
await visitor.goto(`${BASE}/r/${main}`);
const html = await visitor.content();
assert.match(html, /Pledges started here by the end of [A-Z][a-z]+ \d+, \d{4} \(UTC\) are matched \$1 for every \$1 by Example Sponsor Fund, counting up to \$25 of each pledge, up to \$100 in all \(\$100 left\)/);
await visitor.screenshot({ path: `${SHOTS}/match-4-matched-line.png`, fullPage: true });
log('accepted with the passkey: "Pledges started here by the end of <date> (UTC) are matched … by Example Sponsor Fund" shows');

// 3. Small pledges come in; one card will fail. Ship; the undo window passes; pledges collect.
await pledgeVia(main, 10);
await pledgeVia(main, 40); // counted up to $25
const failed = await pledgeVia(main, 15, 'decline'); // never collected: never matched
await ownerApproves(`/v1/items/${main}/ship`, { url: 'https://github.com/example/lumen/releases/tag/v3.0.0' });
await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 30 * MIN).toISOString() });
assert.equal((await matchesOf(offer.id)).matches.length, 0, 'nothing inside the undo window');
await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 61 * MIN).toISOString() });
await settle();
assert.equal((await matchesOf(offer.id)).matches.length, 0, 'not while a pay link is still open');
await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 9 * DAY).toISOString() }); // the failed pledge lapses unpaid
await settle();
await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 9 * DAY + MIN).toISOString() });
await settle();
let o = await matchesOf(offer.id);
assert.equal(o.matches.length, 1, 'exactly one match on the item');
assert.equal(o.matches[0].amount_cents, 3500, '$10 + the first $25 of $40; nothing for the failed $15');
assert.equal(o.matches[0].status, 'collected');
assert.equal((await intentsFor(o.matches[0].id)).length, 1, 'one charge on the sponsor’s card');
assert.equal((await (await fetch(`${BASE}/api/pledges/${failed}`)).json()).pledge.status, 'unpaid');
assert.equal((await byId(main)).collected_cents, 1000 + 4000 + 3500);
log('shipped: nothing matched in the undo window or while a pay link was open; then one match charge of $35 (never the failed pledge)');

// 4. A match runs out across two items (a project-wide offer), and a sponsor withdraws another.
const x = await pricedItem('Export to PDF', 500);
const y = await pricedItem('Tags', 500);
const projectOffer = await offerVia({ project: SLUG, cap_cents: 10_000, ratio_pct: 200, per_pledge_cap_cents: 5000 });
await ownerApproves(`/v1/matches/${projectOffer.id}/accept`, {});
await pledgeVia(x, 40); // 2:1 → $80
await pledgeVia(y, 40); // 2:1 → $80, but only $20 left
await ownerApproves(`/v1/items/${x}/ship`, { url: 'https://github.com/example/lumen/releases/tag/v3.1.0' });
await ownerApproves(`/v1/items/${y}/ship`, { url: 'https://github.com/example/lumen/releases/tag/v3.2.0' });
await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 10 * DAY).toISOString() });
await settle();
await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 10 * DAY + MIN).toISOString() });
await settle();
o = await matchesOf(projectOffer.id);
const charged = o.matches.filter((m) => m.amount_cents > 0).map((m) => m.amount_cents).sort((a, b) => a - b);
assert.deepEqual(charged, [2000, 8000], 'the $100 cap ran out: $80 then $20');
assert.equal(o.used_cents, 10_000);
log('a project-wide offer ran out at its $100 cap: $80 on one item, the $20 left on the next');

const w = await pricedItem('Dark theme', 200);
const withdrawn = await offerVia({ feature_id: w, cap_cents: 10_000, ratio_pct: 100, per_pledge_cap_cents: 2500 });
await ownerApproves(`/v1/matches/${withdrawn.id}/accept`, {});
await pledgeVia(w, 10);
await visitor.goto(withdrawn.manage);
await visitor.screenshot({ path: `${SHOTS}/match-5-sponsor-page.png`, fullPage: true });
await visitor.click('button:has-text("Withdraw my offer")');
await visitor.waitForSelector('text=Your match offer is withdrawn');
o = await matchesOf(withdrawn.id);
assert.equal(o.status, 'withdrawn');
assert.ok(o.method_released_at, 'its card was let go');
const notices = (await owner('GET', '/v1/notices')).json.result.notices;
assert.ok(notices.some((n) => n.kind === 'match_withdrawn'), 'funders on the item are told');
log('a sponsor withdrew from its own page (a button): funders told, card let go');

// 4b. P4: once an item has shipped, its match is owed even if the offer is withdrawn afterwards.
// Timestamps are kept to the second, so each ship waits for the acceptance's second to pass, and each
// withdrawal for the ship's.
const nextSecond = () => new Promise((r) => setTimeout(r, 2100));
const shippedThenWithdrawn = await pricedItem('Offline mode', 300);
const late = await offerVia({ feature_id: shippedThenWithdrawn, cap_cents: 10_000, ratio_pct: 100, per_pledge_cap_cents: 2500 });
await ownerApproves(`/v1/matches/${late.id}/accept`, {});
await nextSecond(); // a match covers items shipped strictly after acceptance (to the second)
await pledgeVia(shippedThenWithdrawn, 20);
await ownerApproves(`/v1/items/${shippedThenWithdrawn}/ship`, { url: 'https://github.com/example/lumen/releases/tag/v3.3.0' });
await nextSecond();
await visitor.goto(late.manage);
const owedText = /You may still be charged a match for "Offline mode", which shipped on \d+ [A-Z][a-z]+ \d{4}/;
const manageText = await visitor.locator('body').innerText();
assert.match(manageText, owedText, 'the sponsor page says what is still owed');
assert.ok(manageText.search(owedText) < manageText.indexOf('Withdraw my offer'), 'said before the button');
await visitor.screenshot({ path: `${SHOTS}/match-6-owed-before-withdraw.png`, fullPage: true });
await visitor.click('button:has-text("Withdraw my offer")');
await visitor.waitForSelector('text=Your match offer is withdrawn');
assert.match(await visitor.locator('body').innerText(), owedText, 'the confirmation says it too');
await visitor.screenshot({ path: `${SHOTS}/match-7-owed-after-withdraw.png`, fullPage: true });
o = await matchesOf(late.id);
assert.equal(o.status, 'withdrawn');
assert.ok(!o.method_released_at, 'the card is kept while a match is owed');

const stopped = await pricedItem('Keyboard shortcuts', 300);
const stopOffer = await offerVia({ feature_id: stopped, cap_cents: 10_000, ratio_pct: 50, per_pledge_cap_cents: 2500 });
await ownerApproves(`/v1/matches/${stopOffer.id}/accept`, {});
await nextSecond();
await pledgeVia(stopped, 30); // half of the first $25 → $12.50
await ownerApproves(`/v1/items/${stopped}/ship`, { url: 'https://github.com/example/lumen/releases/tag/v3.4.0' });
await nextSecond();
{
  const r = await owner('POST', `/v1/matches/${stopOffer.id}/stop`, {});
  assert.equal(r.status, 202, JSON.stringify(r.json));
  const asked = (await owner('GET', `/v1/approvals/${r.json.approval.id}`)).json.result.approval;
  assert.match(asked.summary, /The sponsor may still be charged a match for .*"Keyboard shortcuts", which shipped on \d+ [A-Z][a-z]+ \d{4}/, 'the stop says what is still owed');
  await approveInPage(r.json.approval.id, 'match-8-stop-says-owed.png');
}
assert.equal((await matchesOf(stopOffer.id)).status, 'withdrawn');
// The undo window passes, the pledges are collected, then each owed match is worked out and charged.
await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 61 * MIN).toISOString() });
await settle();
await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 62 * MIN).toISOString() });
await settle();
for (const [poolId, cents] of [[late.id, 2000], [stopOffer.id, 1250]]) {
  o = await matchesOf(poolId);
  assert.equal(o.matches.length, 1, 'exactly one match');
  assert.equal(o.matches[0].amount_cents, cents);
  assert.equal(o.matches[0].status, 'collected');
  assert.equal((await intentsFor(o.matches[0].id)).length, 1, 'one charge on the sponsor’s card');
  assert.ok(o.method_released_at, 'the card is let go once nothing is awaiting a match');
}
await visitor.goto(late.manage);
assert.doesNotMatch(await visitor.locator('body').innerText(), owedText, 'settled: nothing owed any more');
log('P4: a sponsor (page) and a maintainer (stop) withdrew after an item shipped; both were told first; the matches ($20, $12.50) were still charged once, then the cards let go');

// 5. An item that expires is never matched; its offer ends.
const e = await pricedItem('Plugins', 200, 14);
const expiring = await offerVia({ feature_id: e, cap_cents: 10_000, ratio_pct: 100, per_pledge_cap_cents: 2500 });
await ownerApproves(`/v1/matches/${expiring.id}/accept`, {});
await pledgeVia(e, 10);
await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 40 * DAY).toISOString() });
o = await matchesOf(expiring.id);
assert.equal((await byId(e)).status, 'expired');
assert.equal(o.matches.length, 0);
assert.equal(o.status, 'ended');
assert.ok(o.method_released_at);
log('an item that expired: never matched; the offer ended and its card was let go');

const audit = await owner('GET', '/v1/audit');
assert.equal(audit.json.result.ok, true, JSON.stringify(audit.json.result.problems));
for (const s of [SPONSOR.email]) assert.ok(!JSON.stringify(await board()).includes(s), 'no sponsor email in public data');
assert.deepEqual(errors, [], 'no page errors');
log('audit OK; no page errors');
await browser.close();
