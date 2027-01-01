// The builder's share, end to end in a browser (src/claims/share.ts): the maintainer offers a share
// and names a reviewer, backers save cards, a builder claims and builds on (fake) GitHub, it ships,
// the builder is paid by hand and confirms it. Then the cheat: a second builder's pull request is
// closed, the item ships without it, and the reviewer decides. Pretend money, pretend GitHub.
//
//   bash scripts/e2e-all.sh builders
//
// With BOT=1 it stops once the first item is open to build, prints what a builder is given, and waits
// until somebody (an agent, say) has claimed it and opened a pull request through POST /_fake/act.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

const [BASE, SHOTS] = process.argv.slice(2);
const { E2E_TRIAGE: TRIAGE, E2E_BOOTSTRAP: BOOTSTRAP, FAKE_GITHUB } = process.env;
assert.ok(BASE && SHOTS && TRIAGE && BOOTSTRAP && FAKE_GITHUB, 'usage: bash scripts/e2e-all.sh builders');
mkdirSync(SHOTS, { recursive: true });
const REPO = 'octo-dev/kiln';
const log = (...a) => console.log('•', ...a);
const act = (what, ...args) => fetch(FAKE_GITHUB + '/_fake/act', { method: 'POST', body: JSON.stringify({ do: what, args }) }).then((r) => r.json());
const agent = async (method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), authorization: `Bearer ${TRIAGE}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const ok = (r) => (assert.ok(r.status < 300, JSON.stringify(r.json)), r.json);

const browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: 'dark' });
const page = await ctx.newPage();
page.setDefaultTimeout(8000);
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const cdp = await ctx.newCDPSession(page);
await cdp.send('WebAuthn.enable');
await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
let n = 0;
const shot = async (name) => {
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${SHOTS}/${String(++n).padStart(2, '0')}-${name}.png`, fullPage: true });
};

// Set up: a passkey, GitHub connected, a project on octo-dev/kiln with issue sync on.
await page.goto(BASE + '/admin');
await page.click('a:has-text("Sign in with your passkey")');
await page.fill('#enrol-secret', BOOTSTRAP);
await page.click('#enrol-form button[type=submit]');
await page.waitForSelector('#codes:not([hidden])');
await page.click('#codes-done');
await page.click('#signin-btn');
await page.waitForURL(/\/admin#\/new$/);
await page.goto(BASE + '/admin/connect/github');
await page.click('#cg-create');
await page.click('#create-app');
await page.click('#cg-install');
await page.click('#install-app');
await page.waitForURL(/\/installed$/);
/** The agent asks; the maintainer reads it on the approval page and approves with the passkey. */
async function approve(asked, name) {
  const { id } = ok(asked).approval;
  await page.goto('about:blank');
  await page.goto(`${BASE}/admin/approve?id=${id}`);
  await page.waitForSelector('#detail:not([hidden]) button');
  if (name) await shot(name);
  await page.click('#detail button:has-text("Approve")');
  await page.waitForSelector('text=Approved and done.');
}
/** An owner's call, from the signed-in page. */
const owner = (method, path, body) =>
  page.evaluate(async ([m, p, b]) => {
    const r = await fetch(p, { method: m, headers: { ...(b ? { 'content-type': 'application/json' } : {}), 'x-upfund-owner': '1' }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  }, [method, path, body]);
await page.goto(BASE + '/admin');
ok(await owner('POST', '/v1/projects', { slug: 'kiln', name: 'Kiln', repoUrl: `https://github.com/${REPO}` }));
ok(await owner('POST', '/v1/projects/kiln/github', { sync: true }));
const { revision } = ok(await agent('GET', '/v1/projects/kiln/config')).result;
await approve(await agent('POST', '/v1/projects/kiln/config/funding', { revision, changes: { shipUndoMinutes: 0 } }));
const sync = async () => ok(await agent('POST', '/v1/github/sync', { project: 'kiln' }));

async function priced(title, body, goalUsd) {
  const made = ok(await owner('POST', '/v1/projects/kiln/items', { title, body })).result;
  const id = made.id ?? made.item.id;
  ok(await owner('POST', `/v1/items/${id}/publish-issue`, {}));
  await approve(await agent('POST', `/v1/items/${id}/accept`, { goalUsd }));
  const issue = ok(await agent('GET', `/v1/items/${id}`)).result;
  return { id, issue: (issue.item ?? issue).github.issue.number };
}
async function pledge(id, dollars, email) {
  const r = await fetch(`${BASE}/api/features/${id}/pledge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ amount_cents: dollars * 100 }) });
  const { checkout_url } = await r.json();
  await fetch(checkout_url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email, behavior: 'ok', action: 'save' }), redirect: 'manual' });
}
/** Ship. This project has no undo window, so the cards are charged at once. */
const ship = async (id, name) => approve(await agent('POST', `/v1/items/${id}/ship`, { url: 'https://example.com/kiln/releases/1.1.0' }), name);
const publicText = async (id) => {
  await page.goto(`${BASE}/r/${id}`);
  return page.textContent('main');
};
async function until(id, re, seconds = 10) {
  for (let i = 0; i < seconds; i++) {
    await sync();
    const t = await publicText(id);
    if (re.test(t)) return t;
    await page.waitForTimeout(1000);
  }
  assert.fail(`the page never said ${re}: ${await publicText(id)}`);
}

// 1. Offer a share from the item in /admin, as a maintainer would.
const a = await priced('Add a --json flag to `kiln list`', 'Prints the kilns as a JSON array of { name, temp }, one line, nothing else. Without the flag the output stays as it is.', 50);
await page.goto(`${BASE}/admin#/kiln/board/${a.id}`);
await page.waitForSelector('#drawer button:has-text("Offer a builder’s share…")');
await page.click('#drawer button:has-text("Offer a builder’s share…")');
await page.fill('#f-percent', '70');
await page.fill('#f-reviewer', 'umpire');
await shot('offer-share');
await page.click('#drawer button:has-text("Propose (passkey)")');
await page.waitForTimeout(800);
const waiting = ok(await agent('GET', '/v1/approvals?status=pending')).result;
const mine = (waiting.approvals ?? waiting).find((x) => x.op === 'items.builderShare');
if (mine) await approve({ status: 202, json: { approval: { id: mine.id } } }, 'approve-share');
await pledge(a.id, 30, 'one@example.test');
await pledge(a.id, 20, 'two@example.test');
assert.match(await publicText(a.id), /whoever claims this and gets their pull request merged is owed 70%/);
await shot('open-to-build');
log('a share offered in the browser, approved with the passkey, and public');

// 2. Somebody builds it.
if (process.env.BOT) {
  console.log('READY ' + JSON.stringify({ brief: `${BASE}/r/${a.id}/brief.md`, github: FAKE_GITHUB, repo: REPO, issue: a.issue }));
  await until(a.id, /being built by[\s\S]*pull request #\d+/i, 900);
} else {
  await act('comment', REPO, a.issue, 'alice', '/upfund claim');
  await act('openIssue', REPO, { title: 'Add --json', body: `Closes #${a.issue}\n\nUpfund-Agent: Claude Code`, user: 'alice', pull: { files: ['src/list.ts', 'test/list.test.ts'] } });
  await sync();
}
const text = await until(a.id, /being built by @[\w-]+/i);
const builder = /being built by @([\w-]+)/i.exec(text)[1];
const pr = Number(/pull request #(\d+)/i.exec(text)[1]);
await act('merge', REPO, pr);
await sync();
await ship(a.id, 'approve-ship');
assert.match(await until(a.id, new RegExp(`@${builder} is owed \\$35 \\(70%`)), /No payment recorded yet/);
await shot('owed');
await page.goto(`${BASE}/admin#/kiln/board/${a.id}`);
await page.waitForSelector('#drawer-share');
await shot('admin-owed');
await approve(await agent('POST', `/v1/items/${a.id}/builder-paid`, { paidUsd: 33.56 }), 'approve-paid');
await act('comment', REPO, a.issue, builder, '/upfund paid');
await until(a.id, new RegExp(`paid \\$33\\.56\\. @${builder} confirmed it`));
await shot('paid');
log(`@${builder} built it in #${pr}: $50 charged, $35 owed, $33.56 paid by hand, confirmed`);

// 3. The cheat: their pull request is closed and the item ships anyway.
const b = await priced('Show temperatures in Fahrenheit', 'A --fahrenheit flag on `kiln list`.', 40);
await approve(await agent('POST', `/v1/items/${b.id}/builder-share`, { percent: 70, reviewer: 'umpire' }));
await pledge(b.id, 40, 'three@example.test');
await act('comment', REPO, b.issue, 'carol', '/upfund claim');
const theirs = await act('openIssue', REPO, { title: 'Fahrenheit', body: `Closes #${b.issue}`, user: 'carol', pull: { files: ['src/units.ts'] } });
await sync();
await act('close', REPO, theirs.number, 'not_planned', 'octo-dev');
await sync();
await ship(b.id, 'approve-ship-warning');
await until(b.id, /owed to nobody/);
await act('comment', REPO, b.issue, 'carol', '/upfund dispute');
await until(b.id, /@carol asked @umpire to decide/);
await act('comment', REPO, b.issue, 'octo-dev', '/upfund decide maintainer');
await sync();
assert.match(await publicText(b.id), /No decision yet/, 'the maintainer can’t answer it');
await shot('asked');
await act('comment', REPO, b.issue, 'umpire', '/upfund decide builder');
await until(b.id, /@umpire decided it is theirs/);
assert.match(await publicText(b.id), /@carol is owed \$28/);
await shot('decided');
await page.goto(`${BASE}/p/kiln`);
assert.match(await page.textContent('#track-record'), /\$33\.56 paid to builders of \$63 owed before card fees · 1 builder asked the reviewer for a decision/);
await shot('board');
await page.setViewportSize({ width: 375, height: 780 });
await page.goto(`${BASE}/r/${b.id}`);
assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0, 'fits a phone');
await shot('decided-phone');
log('skipped: pull request closed, shipped anyway; the maintainer couldn’t answer, the reviewer decided for the builder, and the board says so');
assert.deepEqual(errors, []);
await browser.close();
