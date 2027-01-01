// Loopback end-to-end run of v1, driven through the real pages in a browser with a virtual passkey
// (Chromium's WebAuthn testing API), against a running upfund with the dev fake Stripe (no keys →
// the server starts it). Money first (price, pledge, ship, lapse), then the public side (votes and
// holds, duplicates, flag for review, the README card, the embed).
//
// The maintainer's agent holds only the triage token and talks to /v1, the one maintainer surface:
// it asks, and every money or confirm-tier step waits for the maintainer on /admin/approve. The
// maintainer's own direct calls (the sweep, the audit) go through the browser's passkey session.
//
//   export E2E_TRIAGE=$(openssl rand -hex 24) E2E_BOOTSTRAP=$(openssl rand -hex 24)
//   UPFUND_DB_PATH=/tmp/e2e.sqlite PORT=4417 FAKE_STRIPE_PORT=4418 PUBLIC_URL=http://localhost:4417 RATE_LIMIT_MAX=5000 \
//     RELAY_RANGES_URL=off UPFUND_TRIAGE_TOKEN=$E2E_TRIAGE UPFUND_BOOTSTRAP_TOKEN=$E2E_BOOTSTRAP pnpm start
//   node scripts/e2e-loopback.mjs http://localhost:4417 http://127.0.0.1:4418 <shots-dir>
//
// CHROME_PATH may point at a Chromium/headless-shell binary. Uses a fresh, empty database:
// the maintainer creates the "flowstate" board first, then its items. Passkeys need a name, so the board is browsed at
// localhost, never 127.0.0.1. Every browser here comes from one address, so the vote guards see
// one network: that is what the private-tab steps rely on.

import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const [BASE, FAKE, SHOTS] = process.argv.slice(2);
const TRIAGE = process.env.E2E_TRIAGE;
const BOOTSTRAP = process.env.E2E_BOOTSTRAP;
assert.ok(BASE && FAKE && SHOTS && TRIAGE && BOOTSTRAP, 'usage: see the header of this script');
const SLUG = 'flowstate';
const log = (...a) => console.log('•', ...a);
/** /v1 returns stranger-written text as `{ untrusted: { text } }`; reports read the text. */
const text = (v) => (typeof v === 'string' ? v : v?.untrusted?.text ?? v);

/** The maintainer's agent: the triage token, on /v1. It can ask; it can never approve. */
const agent = async (method, path, body) => {
  const r = await fetch(BASE + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), authorization: `Bearer ${TRIAGE}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const board = async () => (await (await fetch(`${BASE}/api/projects/${SLUG}`)).json()).features;
const byTitle = async (t) => (await board()).find((f) => f.title === t);
const fakeState = async () => (await fetch(`${FAKE}/_state`)).json();
const settle = () => new Promise((r) => setTimeout(r, 400));

const browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
const page = await ctx.newPage();
page.on('dialog', (d) => d.accept());
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

/** The maintainer in person: a /v1 call from the browser's passkey-created session. */
const owner = async (method, path, body) => {
  const r = await page.request.fetch(BASE + path, { method, ...(body ? { data: body } : {}) });
  return { status: r.status(), json: await r.json().catch(() => ({})) };
};

// A virtual platform authenticator with user verification: a passkey on "this laptop".
const cdp = await ctx.newCDPSession(page);
await cdp.send('WebAuthn.enable');
await cdp.send('WebAuthn.addVirtualAuthenticator', {
  options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
});

// 1. The maintainer enrols a passkey with the bootstrap secret, keeps the recovery codes, signs in.
await page.goto(`${BASE}/admin/approve`);
await page.waitForSelector('#enrol:not([hidden])');
await page.fill('#enrol-form input[name=secret]', BOOTSTRAP);
await page.click('#enrol-form button[type=submit]');
await page.waitForSelector('#codes:not([hidden])');
const codes = (await page.textContent('#codes-list')).trim().split('\n');
assert.equal(codes.length, 10, 'ten recovery codes, shown once');
await page.screenshot({ path: `${SHOTS}/a1-passkey-enrolled-codes.png`, fullPage: true });
await page.click('#codes-done');
await page.click('#signin-btn');
await page.waitForSelector('#queue:not([hidden])');
assert.equal((await owner('GET', '/v1/whoami')).json.principal, 'owner');
assert.equal((await agent('GET', '/v1/whoami')).json.principal, 'agent');
log('maintainer: passkey enrolled (virtual authenticator), 10 recovery codes shown once, signed in');

// A new instance is empty: the maintainer creates the board (their own click runs at once).
assert.equal((await owner('GET', '/v1/projects')).json.result.projects.length, 0, 'no seeded projects');
assert.equal((await owner('POST', '/v1/projects', { slug: SLUG, name: 'Flowstate' })).status, 200);
log('maintainer created the flowstate board');

/** The maintainer opens an approval in /admin and approves it (with the passkey when it's money). */
async function approveInPage(approvalId, shot) {
  await page.goto(`${BASE}/admin/approve?id=${approvalId}`);
  await page.waitForSelector('#detail:not([hidden]) button');
  if (shot) await page.screenshot({ path: `${SHOTS}/${shot}`, fullPage: true });
  await page.click('#detail button:has-text("Approve")');
  await page.waitForSelector('text=Approved and done.');
}
/** What the agent reads while it waits: the approval's status and, once done, its result. */
const approval = async (id) => (await agent('GET', `/v1/approvals/${id}`)).json.result.approval;
/** The agent asks for an operation; the answer is an approval that carries only an id. */
async function ask(path, body, tier) {
  const r = await agent('POST', path, body);
  assert.equal(r.status, 202, JSON.stringify(r.json));
  assert.equal(r.json.status, 'approval_required');
  assert.equal(r.json.approval.tier, tier, `${path} is ${tier}-tier`);
  assert.ok(r.json.approval.url.endsWith(`/admin/approve?id=${r.json.approval.id}`), 'the link carries only an id');
  return r.json.approval.id;
}

const epubDraft = await ask(`/v1/projects/${SLUG}/items`, { title: 'E2E: export to EPUB' }, 'confirm');
const lapseDraft = await ask(`/v1/projects/${SLUG}/items`, { title: 'E2E: lapses uncharged' }, 'confirm');
assert.equal(await byTitle('E2E: export to EPUB'), undefined, 'a draft is not on the board');
await page.goto(`${BASE}/admin/approve`);
await page.waitForSelector('#pending li a');
await page.screenshot({ path: `${SHOTS}/a2-approvals-waiting.png`, fullPage: true });
await approveInPage(epubDraft);
await approveInPage(lapseDraft);
const epubId = (await approval(epubDraft)).result.item.id;
const lapseId = (await approval(lapseDraft)).result.item.id;
const epubAsk = await ask(`/v1/items/${epubId}/accept`, { goalUsd: 50 }, 'passkey');
const lapseAsk = await ask(`/v1/items/${lapseId}/accept`, { goalUsd: 20, days: 14 }, 'passkey');
assert.ok([401, 403].includes((await agent('POST', `/api/admin/approvals/${epubAsk}/decide`, { decision: 'approve' })).status), 'the agent cannot approve');
assert.ok(!(await agent('GET', '/v1/ops')).json.ops.some((o) => /^approvals\.(approve|decide|confirm)/.test(o.name)), 'no operation decides an approval');
assert.equal((await byTitle('E2E: export to EPUB')).pledges_open, false);
await approveInPage(epubAsk, 'a3-approve-price.png');
await approveInPage(lapseAsk);
assert.equal((await byTitle('E2E: export to EPUB')).pledges_open, true);
assert.equal((await approval(epubAsk)).status, 'done', 'the agent sees an explicit completion');
log('agent drafted two items (confirmed with a click) and asked to price them (approved with the passkey); both open for pledges');

// 3. A visitor posts a request (free; no money). Posting casts their own vote: the page they land
// on says "✓ voted". It can't take pledges, and can't be priced until the maintainer adopts it.
/** Post from the board's form; if similar requests are suggested, go "Mine's different → post anyway". */
async function postRequest(p, title, { note = null, body = '' } = {}) {
  await p.goto(`${BASE}/p/${SLUG}`);
  // The board looks for similar requests as you type (debounced). Wait for the lookup of exactly
  // these words, then for the page to show its answer: no fixed sleep to race it.
  const looked = p.waitForResponse((r) => {
    if (!r.url().endsWith('/similar') || r.request().method() !== 'POST') return false;
    const sent = JSON.parse(r.request().postData() || '{}');
    return sent.title === title.trim() && sent.body === body.trim();
  });
  await p.fill('#suggest input[name=title]', title);
  if (body) await p.fill('#suggest textarea[name=body]', body);
  const similar = ((await (await looked).json()).matches || []).length > 0;
  if (similar) {
    await p.waitForSelector('#similar:not([hidden])');
    await p.click('#post-anyway');
    if (note) await p.fill('#differ input[name=differ]', note);
    await p.click(note ? '#differ-post' : '#differ-skip');
  } else await p.click('#submit-button');
  await p.waitForURL(/\/r\/[0-9a-f-]{36}$/);
  return p.url().split('/r/')[1];
}
const darkId = await postRequest(page, 'E2E: dark mode');
await page.waitForSelector('.vote.voted');
assert.equal((await page.locator('.item .vote').textContent()).trim(), '✓ voted');
await page.goto(`${BASE}/p/${SLUG}`);
const darkRow = page.locator('.item', { hasText: 'E2E: dark mode' });
assert.equal((await darkRow.locator('.vote').textContent()).trim(), '✓ voted', 'the board remembers this browser voted');
assert.equal(await darkRow.locator('.pledge').count(), 0, 'a community request has no pledge button');
assert.equal((await agent('POST', `/v1/items/${darkId}/accept`, { goalUsd: 30 })).json.error, 'adopt_first', 'a stranger’s words are never priced');
await page.screenshot({ path: `${SHOTS}/e2e-1-board-open.png`, fullPage: true });
log('visitor request posted (with their own vote); no pledges on it, and no price until it is adopted');

// 4. Pledge $25 on the open item, the normal way: save card, land on the done page.
async function pledgeVia(title, dollars, email, behavior, { closeTab = false } = {}) {
  const p = await ctx.newPage();
  p.on('dialog', (d) => d.accept());
  await p.goto(`${BASE}/p/${SLUG}`);
  const row = p.locator('.item', { hasText: title });
  await row.locator('input[name=amount]').fill(String(dollars));
  await row.locator('.pledge button[data-rail=""]').click();
  await p.waitForURL(/\/checkout\/cs_test_/);
  await p.fill('input[name=email]', email);
  await p.check(`input[name=behavior][value=${behavior}]`);
  if (closeTab) {
    // The pledger closes the tab the moment they click save: the redirect never lands.
    await p.route('**/pledge/done**', (route) => route.abort());
    await p.click('button[value=save]');
    await p.waitForTimeout(200);
    await p.close();
    return null;
  }
  await p.click('button[value=save]');
  await p.waitForURL(/\/pledge\/done/);
  await p.waitForSelector('text=Nothing has been charged');
  return p;
}

const done = await pledgeVia('E2E: export to EPUB', 25, 'backer-one@example.test', 'ok');
await done.screenshot({ path: `${SHOTS}/e2e-2-pledge-saved.png`, fullPage: true });
await done.close();
let epub = await byTitle('E2E: export to EPUB');
assert.equal(epub.pledged_cents, 2500);
assert.equal((await fakeState()).payment_intents.length, 0, 'saving a card charges nothing');
log('pledge 1 ($25) saved via checkout; done page shown; nothing charged');

// 5. Pledge $10 and close the tab before the success page: the webhook alone must record it.
await pledgeVia('E2E: export to EPUB', 10, 'backer-two@example.test', 'ok', { closeTab: true });
await settle();
epub = await byTitle('E2E: export to EPUB');
assert.equal(epub.pledged_cents, 3500, 'tab-closed pledge still counted');
assert.equal(epub.backers, 2);
log('pledge 2 ($10) with the tab closed mid-redirect: recorded by webhook anyway');

// 5b. A funder saves a card, then cancels it from their own link before anything ships.
{
  const p = await pledgeVia('E2E: export to EPUB', 5, 'changed-mind@example.test', 'ok');
  await p.click('#manage');
  await p.waitForSelector('text=Cancel my pledge');
  await p.click('text=Cancel my pledge');
  await p.waitForSelector('text=Released. Nothing was charged');
  await p.screenshot({ path: `${SHOTS}/e2e-2b-funder-canceled.png`, fullPage: true });
  await p.close();
  assert.equal((await byTitle('E2E: export to EPUB')).pledged_cents, 3500, 'the canceled $5 no longer counts');
  log('pledge 2b ($5) saved, then canceled by the funder from their manage link: released');
}

// 6. A checkout opened and abandoned (never saved): nothing recorded.
{
  const p = await ctx.newPage();
  await p.goto(`${BASE}/p/${SLUG}`);
  const row = p.locator('.item', { hasText: 'E2E: export to EPUB' });
  await row.locator('input[name=amount]').fill('7');
  await row.locator('.pledge button[data-rail=""]').click();
  await p.waitForURL(/\/checkout\/cs_test_/);
  await p.close();
}
assert.equal((await byTitle('E2E: export to EPUB')).pledged_cents, 3500);
log('abandoned checkout: not counted');

// 7. Pledge $15 on the item that will lapse.
const lapseDone = await pledgeVia('E2E: lapses uncharged', 15, 'backer-three@example.test', 'ok');
await lapseDone.close();
assert.equal((await byTitle('E2E: lapses uncharged')).pledged_cents, 1500);
log('pledge 3 ($15) on the 14-day item');

await page.goto(`${BASE}/p/${SLUG}`);
await page.waitForSelector('.item');
await page.screenshot({ path: `${SHOTS}/e2e-3-board-pledged.png`, fullPage: true });

// 8. The agent asks to ship. A private link is refused at once; a public one waits for approval.
assert.equal((await agent('POST', `/v1/items/${epub.id}/ship`, { url: 'http://localhost/nope' })).json.error, 'ship_url_must_be_public_https');
const shipAsk = await ask(`/v1/items/${epub.id}/ship`, { url: 'https://github.com/example/flowstate/releases/tag/v1.4.0' }, 'passkey');
await approveInPage(shipAsk, 'a4-approve-ship.png');
await settle();
epub = await byTitle('E2E: export to EPUB');
assert.equal(epub.status, 'shipping', 'inside the one-hour undo window');
assert.equal((await fakeState()).payment_intents.length, 0, 'nothing charged inside the window');
// The sweep's clock override is the maintainer's alone (web only), never the agent's.
assert.equal((await agent('POST', '/v1/sweep', { now: new Date().toISOString() })).json.error, 'owner_only');
// The window closes (the sweep's clock moved on, which dev allows): now the charges run.
assert.equal((await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 61 * 60_000).toISOString() })).status, 200);
await settle();
epub = await byTitle('E2E: export to EPUB');
assert.equal(epub.status, 'shipped');
assert.equal(epub.collected_cents, 3500, 'both pledges collected (per Stripe webhooks)');
assert.equal(epub.pledged_cents, 0);
log('ship approved with the passkey; nothing charged in the undo window; after it, both pledges charged once ($35)');

// 9. The deadline passes for the second item: the sweep releases its pledge, uncharged.
const swept = await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 15 * 86400000).toISOString() });
assert.equal(swept.json.result.expired, 1);
await settle();
const lapsed = await byTitle('E2E: lapses uncharged');
assert.equal(lapsed.status, 'expired');
assert.equal(lapsed.pledged_cents, 0);
assert.equal(lapsed.collected_cents, 0);
log('deadline passed: item expired, pledge released, $0 collected');

// 10. Cross-check with (fake) Stripe: exactly two charges, the right amounts; the lapsed card detached.
const st = await fakeState();
const pis = st.payment_intents;
assert.deepEqual(
  pis.map((p) => p.amount).sort((a, b) => a - b),
  [1000, 2500],
);
assert.ok(pis.every((p) => p.status === 'succeeded' && p.off_session === true));
assert.equal((await agent('GET', '/v1/audit')).status, 403, "funders' details: never the agent");
const audit = (await owner('GET', '/v1/audit')).json.result;
assert.equal(audit.ok, true, JSON.stringify(audit.problems));
const lapsedPledge = audit.pledges.find((p) => p.feature_id === lapseId && p.status === 'released');
assert.ok(lapsedPledge, 'the lapse pledge is released');
const pm = st.payment_methods.find((m) => m.id === lapsedPledge.payment_method_ref);
assert.equal(pm.customer, null, 'its card is detached at Stripe');
assert.ok(!pis.some((p) => p.payment_method === lapsedPledge.payment_method_ref), 'and it was never charged');
for (const p of audit.pledges.filter((x) => x.status === 'collected')) {
  assert.ok(
    pis.find((pi) => pi.id === p.payment_ref && pi.amount === p.amount_cents),
    `collected ${p.id} traces to ${p.payment_ref}`,
  );
}
log('Stripe cross-check: 2 PaymentIntents (25.00, 10.00) succeeded off-session; lapsed card detached, never charged; audit ok');

await page.goto(`${BASE}/p/${SLUG}`);
await page.waitForSelector('.item');
await page.screenshot({ path: `${SHOTS}/e2e-5-board-final.png`, fullPage: true });

// Phone width: the board must fit without sideways scrolling.
{
  const phone = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const pp = await phone.newPage();
  await pp.goto(`${BASE}/p/${SLUG}`);
  await pp.waitForSelector('.item');
  const overflow = await pp.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 0, `board overflows phone width by ${overflow}px`);
  await pp.screenshot({ path: `${SHOTS}/e2e-6-board-phone.png`, fullPage: true });
  await phone.close();
}

// ─── The public side ──────────────────────────────────────────────────────────────────────────
const C = (name) => `${SHOTS}/lane-c-${name}.png`;
const heldOn = async (id) => (await agent('GET', `/v1/projects/${SLUG}/holds`)).json.result.votes.filter((v) => v.feature_id === id);
const countedOn = async (id) => (await agent('GET', `/v1/projects/${SLUG}/items?includeHidden=true`)).json.result.items.find((f) => f.id === id).votes_now;
const decisionLog = async () => (await agent('GET', `/v1/projects/${SLUG}/decisions`)).json.result.decisions;

// 11. A vote, a private-tab repeat and the grace allowance. Each new browser context is a fresh
// "private window": new storage, same network, same browser family.
const x = await (async () => {
  const p = await ctx.newPage();
  return postRequest(p, 'E2E: offline mode', { body: 'Keep writing on a plane.' }).finally(() => p.close());
})();
{
  const stale = (await heldOn(x)).map((v) => v.id); // start clean: the maintainer rejects any stray holds
  if (stale.length) assert.equal((await owner('POST', `/v1/projects/${SLUG}/holds/reject`, { kind: 'vote', ids: stale })).json.status, 'done');
}
const votesBefore = await countedOn(x); // the poster's own vote
async function voteInFreshWindow(id, shot) {
  const w = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  const p = await w.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(`${BASE}/r/${id}`);
  await p.click('.item .vote');
  await p.waitForSelector('.item .vote.voted');
  const shown = (await p.locator('.item .vote').textContent()).trim();
  if (shot) await p.screenshot({ path: C(shot), fullPage: true });
  await w.close();
  return shown;
}
assert.equal(await voteInFreshWindow(x, '1-voted'), '✓ voted');
assert.equal(await countedOn(x), votesBefore + 1, 'the first vote from a fresh window counts');
log(`vote: counted (${votesBefore + 1} counted on "E2E: offline mode")`);
// The poster's vote and one fresh window make two from this network + browser family: the grace
// allowance (2 by default) is used up, so the next private window is held, and still sees ✓.
assert.equal(await voteInFreshWindow(x, '2-private-tab-held'), '✓ voted', 'a held vote looks the same to the voter');
const held = await heldOn(x);
assert.equal(held.length, 1);
assert.deepEqual(held[0].reasons, ['private_tab_repeat']);
assert.equal(await countedOn(x), votesBefore + 1, 'the repeat does not count');
// Releasing it would add weight on a stranger's say-so: the agent can only ask, for the passkey.
assert.equal((await agent('POST', `/v1/projects/${SLUG}/holds/release`, { kind: 'vote', ids: [held[0].id] })).json.approval.tier, 'passkey');
log('private-tab repeat: held (private_tab_repeat), the voter still saw ✓ voted; grace allowance of 2 held exactly; releasing it needs the passkey');

// 12. A duplicate suggestion, clicked through to its page.
const syncId = await (async () => {
  const p = await ctx.newPage();
  return postRequest(p, 'Sync notes across devices', { body: 'iCloud or Dropbox' }).finally(() => p.close());
})();
{
  const p = await ctx.newPage();
  await p.goto(`${BASE}/p/${SLUG}`);
  await p.fill('#suggest input[name=title]', 'sync my notes between devices');
  await p.waitForSelector('#similar:not([hidden])');
  const link = p.locator('.upf-similar-link', { hasText: 'Sync notes across devices' });
  await link.waitFor();
  await p.locator('#suggest').screenshot({ path: C('3-similar') });
  await link.click();
  await p.waitForURL(`${BASE}/r/${syncId}`);
  assert.match(await p.locator('h1.title').textContent(), /Sync notes across devices/);
  await p.close();
}
log('duplicate suggestion shown while typing; its link opens the existing request');

// 13. "Mine's different → post anyway", with a difference statement saved on the new request.
{
  const p = await ctx.newPage();
  const mine = await postRequest(p, 'Sync notes to my phone', { note: 'Phone only, over local Wi-Fi, no cloud account' });
  await p.waitForSelector('.upf-differs');
  assert.match(await p.locator('.upf-differs').textContent(), /Phone only, over local Wi-Fi, no cloud account/);
  assert.equal(await p.locator(`.upf-differs a[href="/r/${syncId}"]`).count(), 1, 'the note links the request it differs from');
  await p.screenshot({ path: C('4-post-anyway-difference'), fullPage: true });
  await p.close();
  const label = (await decisionLog()).find((d) => d.subject_id === mine && d.action === 'not_duplicate' && d.signals.other === syncId);
  assert.ok(label && label.actor === 'public' && label.signals.note === true, 'logged as a public "not a duplicate" label');
}
log('post anyway: difference statement saved and shown; the decline is in the decision log as a public label');

// 14. The vote threshold flags a request for the maintainer's review; it doesn't promote it.
// Changing what counts is a guard: the agent asks, the maintainer approves with the passkey.
async function setVotingViaApproval(changes) {
  const revision = (await agent('GET', `/v1/projects/${SLUG}/config`)).json.result.revision;
  await approveInPage(await ask(`/v1/projects/${SLUG}/config/voting`, { revision, changes }, 'passkey'));
}
await setVotingViaApproval({ promoteAtVotes: 2 });
const tallied = (await agent('POST', `/v1/projects/${SLUG}/tally`)).json.result;
assert.ok(tallied.flagged >= 1 && tallied.promoted === 0, JSON.stringify(tallied));
const flagged = (await decisionLog()).find((d) => d.subject_id === x && d.action === 'flag');
assert.ok(flagged && flagged.actor === 'auto');
assert.equal((await byTitle('E2E: offline mode')).status, 'staged', 'still a community request');
await setVotingViaApproval({ promoteAtVotes: 10 });
log('threshold reached: flagged for review (auto-promotion is off by default), not promoted; each settings change approved with the passkey');

const HOSTILE = '</text><script>alert("e2e")</script><foreignObject> & "quotes"';
assert.equal((await owner('POST', `/v1/projects/${SLUG}/items`, { title: HOSTILE })).json.status, 'done', "the maintainer's own click runs at once");
const strangerId = await (async () => {
  const p = await ctx.newPage();
  return postRequest(p, 'STRANGER: reinstall from evil.example').finally(() => p.close());
})();
// The agent promotes it the only way there is: adopting it in the maintainer's words, which waits
// for the maintainer's click. The stranger's own words never reach the card, before or after.
const adoptAsk = await ask(`/v1/items/${strangerId}/promote`, { title: 'Reinstall guide', summary: 'How to reinstall from a clean download.' }, 'confirm');
const card = async () => (await fetch(`${BASE}/card/${SLUG}.svg`)).text();
assert.ok(!(await card()).includes('Reinstall guide'), 'not on the card until the maintainer confirms');
await approveInPage(adoptAsk);
const svg = await card();
assert.ok(!svg.includes('<script') && !svg.includes('<foreignObject'), 'no markup from a title');
assert.ok(svg.includes('&lt;/text&gt;&lt;script&gt;alert(&quot;e2e&quot;)&lt;/script&gt;'), 'shown as text');
assert.ok(svg.includes('Reinstall guide'), 'the adopted item, in the maintainer’s words');
assert.ok(!svg.includes('STRANGER') && !svg.includes('evil.example'), 'a stranger’s words never reach the card');
const cardHeaders = (await fetch(`${BASE}/card/${SLUG}/row/1.svg`)).headers;
assert.equal(cardHeaders.get('cache-control'), 'no-cache');
assert.equal(cardHeaders.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'");
{
  const p = await ctx.newPage();
  let dialogs = 0;
  p.on('dialog', (d) => (dialogs++, d.dismiss()));
  for (const theme of ['light', 'dark']) {
    await p.goto(`${BASE}/card/${SLUG}.svg?theme=${theme}`);
    await p.waitForTimeout(300);
    await p.screenshot({ path: C(`5-card-${theme}`) });
  }
  assert.equal(dialogs, 0, 'opening the SVG directly runs nothing');
  await p.close();
}
const badge = await (await fetch(`${BASE}/badge/${SLUG}.json`)).json();
assert.equal(badge.schemaVersion, 1);
log(`README card: hostile title escaped, nothing ran when opened directly; the adopted request shows only the maintainer's words; badge "${badge.label} | ${badge.message}"`);

// 16. The embed on someone else's site: the component votes; the iframe is a real boundary.
{
  const http = await import('node:http');
  const snip = await (await fetch(`${BASE}/embed/snippet/${SLUG}`)).json();
  const host = http.createServer((q, r) => (r.setHeader('content-type', 'text/html'), r.end(`<!doctype html><title>host</title><h1>A host site</h1>${snip.component}<hr>${snip.iframe}`)));
  await new Promise((r) => host.listen(0, '127.0.0.1', r));
  const w = await browser.newContext({ viewport: { width: 1000, height: 1200 } });
  const p = await w.newPage();
  p.on('pageerror', (e) => errors.push(`embed host: ${e.message}`));
  await p.goto(`http://127.0.0.1:${host.address().port}/`);
  const comp = p.locator('upfund-board');
  await comp.locator('li').first().waitFor();
  const target = comp.locator('li', { hasText: 'Sync notes across devices' }).locator('button');
  await target.click();
  await p.waitForFunction(() => [...document.querySelector('upfund-board').shadowRoot.querySelectorAll('button')].some((b) => b.textContent.includes('voted')));
  const frame = p.frameLocator('iframe');
  await frame.locator('.item').first().waitFor();
  assert.equal(await frame.locator('form.pledge').count(), 0, 'no money form inside the embed');
  assert.equal(await p.evaluate(() => document.querySelector('iframe').contentDocument), null, 'the host page cannot read the iframe');
  await p.screenshot({ path: C('6-embed'), fullPage: true });
  await w.close();
  host.close();
}
log('embed: the web component voted (SRI-pinned script); the iframe holds no money form and the host cannot read it');

// 17. The board, as a visitor sees it now, on a laptop and a phone.
await page.goto(`${BASE}/p/${SLUG}`);
await page.waitForSelector('.item');
await page.screenshot({ path: C('7-board'), fullPage: true });
{
  const phone2 = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const pp2 = await phone2.newPage();
  await pp2.goto(`${BASE}/p/${SLUG}`);
  await pp2.waitForSelector('.item');
  const over = await pp2.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(over <= 0, `board overflows phone width by ${over}px`);
  await pp2.screenshot({ path: C('8-board-phone'), fullPage: true });
  await phone2.close();
}

// 18. What the agent asked for and what the maintainer decided are told apart (M3, the activity log).
{
  const activity = (await agent('GET', '/v1/activity')).json.result.activity;
  assert.ok(activity.some((a) => a.op === 'items.accept' && a.actor === 'triage token' && a.outcome === 'proposed'));
  assert.ok(activity.some((a) => a.op === 'items.promote' && a.actor === 'maintainer (passkey session)' && a.outcome === 'done (approved)'));
  const accepted = (await decisionLog()).filter((d) => d.action === 'accept');
  assert.ok(accepted.length >= 2 && accepted.every((d) => d.actor === 'maintainer'), 'accepting is the maintainer’s decision');
}
log('activity: the agent proposed, the maintainer approved; the decision log labels each');

assert.deepEqual(errors, [], 'no page errors');
console.log(
  JSON.stringify(
    {
      ok: true,
      charges: pis.map((p) => ({ id: p.id, amount: p.amount, status: p.status })),
      pledges: audit.pledges.map((p) => ({
        feature: text(p.feature_title),
        amount: p.amount_cents,
        status: p.status,
        payment_ref: p.payment_ref,
      })),
    },
    null,
    1,
  ),
);
await browser.close();
