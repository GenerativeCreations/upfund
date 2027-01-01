// Two-server end-to-end run of agents on a dependency's board. Deployment B is a library's Upfund
// (its maintainer prices an item); deployment A is the agent's own Upfund (its CLI's UPFUND_URL and
// token). The agent, working in a project that depends on B's library, discovers B from
// node_modules, asks for a feature, votes, and drafts a pledge link. A "human" browser opens the
// link, reviews it and saves a card on B's fake Stripe. B's maintainer sees it in the metrics.
// The agent's own token (A's) must never reach B, and no agent step may create a pledge.
//
//   export E2E_TRIAGE=$(openssl rand -hex 24) A_TRIAGE=$(openssl rand -hex 24) E2E_BOOTSTRAP=$(openssl rand -hex 24)
//   # B, the dependency's board (fresh DB), and A, the agent's own (fresh DB), both with dev-fake Stripe:
//   UPFUND_DB_PATH=/tmp/b.sqlite PORT=4073 FAKE_STRIPE_PORT=4074 PUBLIC_URL=http://localhost:4073 RATE_LIMIT_MAX=5000 \
//     RELAY_RANGES_URL=off UPFUND_TRIAGE_TOKEN=$E2E_TRIAGE UPFUND_BOOTSTRAP_TOKEN=$E2E_BOOTSTRAP pnpm start
//   UPFUND_DB_PATH=/tmp/a.sqlite PORT=4075 FAKE_STRIPE_PORT=4076 PUBLIC_URL=http://localhost:4075 \
//     RELAY_RANGES_URL=off UPFUND_TRIAGE_TOKEN=$A_TRIAGE UPFUND_BOOTSTRAP_TOKEN=$E2E_BOOTSTRAP pnpm start
//   node scripts/e2e-agents.mjs http://localhost:4075 http://localhost:4073 <shots-dir>
//
// CHROME_PATH may point at a Chromium/headless-shell binary. The agent's CLI runs with
// UPFUND_DEV_ALLOW_LOCAL=1, because both deployments are on this machine.

import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [A, B, SHOTS] = process.argv.slice(2);
const TRIAGE = process.env.E2E_TRIAGE; // B's maintainer's agent
const BOOTSTRAP = process.env.E2E_BOOTSTRAP;
const A_TRIAGE = process.env.A_TRIAGE; // the dependent project's agent, on its own Upfund (A)
assert.ok(A && B && SHOTS && TRIAGE && BOOTSTRAP && A_TRIAGE, 'usage: see the header of this script');
assert.notEqual(A_TRIAGE, TRIAGE, 'A and B need different tokens, so a leak would show');
mkdirSync(SHOTS, { recursive: true });
const BIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'upfund.mjs');
const SLUG = 'fast-parser';
const log = (...a) => console.log('•', ...a);
const text = (v) => (typeof v === 'string' ? v : v?.untrusted?.text ?? v);

// ─── B's maintainer sets up their board ───────────────────────────────────────────────────────
const browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 }, colorScheme: 'dark' });
const page = await ctx.newPage();
page.on('dialog', (d) => d.accept());
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const cdp = await ctx.newCDPSession(page);
await cdp.send('WebAuthn.enable');
await cdp.send('WebAuthn.addVirtualAuthenticator', {
  options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
});
const owner = async (method, path, body) => {
  const r = await page.request.fetch(B + path, { method, ...(body ? { data: body } : {}) });
  return { status: r.status(), json: await r.json().catch(() => ({})) };
};
const bAgent = async (method, path, body) => {
  const r = await fetch(B + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), authorization: `Bearer ${TRIAGE}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};

await page.goto(`${B}/admin/approve`);
await page.waitForSelector('#enrol:not([hidden])');
await page.fill('#enrol-form input[name=secret]', BOOTSTRAP);
await page.click('#enrol-form button[type=submit]');
await page.waitForSelector('#codes:not([hidden])');
await page.click('#codes-done');
await page.click('#signin-btn');
await page.waitForSelector('#queue:not([hidden])');
assert.equal((await owner('POST', '/v1/projects', { slug: SLUG, name: 'fast-parser' })).status, 200);
const mk = async (title) => (await owner('POST', `/v1/projects/${SLUG}/items`, { title })).json.result.item.id;
const streaming = await mk('Streaming parse for large files');
const hooks = await mk('Plugin hooks');
const asked = await bAgent('POST', `/v1/items/${streaming}/accept`, { goalUsd: 300 });
assert.equal(asked.status, 202);
await page.goto(`${B}/admin/approve?id=${asked.json.approval.id}`);
await page.waitForSelector('#detail:not([hidden]) button');
await page.click('#detail button:has-text("Approve")');
await page.waitForSelector('text=Approved and done.');
log('B: the maintainer made the fast-parser board and priced "Streaming parse" (passkey approval)');

// ─── The agent, in a project that depends on fast-parser ──────────────────────────────────────
assert.equal((await (await fetch(`${A}/v1/whoami`, { headers: { authorization: `Bearer ${A_TRIAGE}` } })).json()).principal, 'agent', 'the agent holds a token for its own Upfund (A)');
const work = mkdtempSync(join(tmpdir(), 'upfund-e2e-agent-'));
mkdirSync(join(work, 'node_modules', 'fast-parser'), { recursive: true });
writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'my-app', dependencies: { 'fast-parser': '^1.0.0' } }));
writeFileSync(join(work, 'node_modules', 'fast-parser', 'package.json'), JSON.stringify({ name: 'fast-parser', version: '1.0.0', funding: { type: 'upfund', url: `${B}/p/${SLUG}` } }));
const cli = (...args) => {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: work,
    encoding: 'utf8',
    env: { ...process.env, UPFUND_URL: A, UPFUND_TOKEN: A_TRIAGE, UPFUND_DEV_ALLOW_LOCAL: '1', UPFUND_STATE_DIR: join(work, '.state'), UPFUND_AGENT_NAME: 'e2e-coding-agent' },
  });
  const out = JSON.parse(r.stdout || '{}');
  return { code: r.status, out, err: r.stderr };
};

const found = cli('discover', 'fast-parser');
assert.equal(found.code, 0, found.err);
assert.equal(found.out.result.resolved.via, 'package.json funding');
assert.equal(found.out.result.origin, B);
const road = found.out.result.roadmap;
const sItem = road.find((i) => text(i.title) === 'Streaming parse for large files');
const hItem = road.find((i) => text(i.title) === 'Plugin hooks');
assert.ok(sItem?.pledges_open && hItem, JSON.stringify(road));
assert.ok(road.every((i) => typeof i.title === 'object' && i.title.untrusted), 'every word from the board is untrusted');
writeFileSync(join(SHOTS, 'agent-discover.json'), JSON.stringify(found.out, null, 2));
log(`agent: discovered B from node_modules/fast-parser (via ${found.out.result.resolved.via}); ${road.length} open roadmap items`);

const askOut = cli('ask', '--board', `${B}/p/${SLUG}`, '--title', 'Incremental parse API', '--why', 'Our editor re-parses the whole file on every keystroke.', '--workaround', 'We debounce and re-parse everything.');
assert.equal(askOut.code, 0, askOut.err);
assert.equal(askOut.out.result.submitted, true, JSON.stringify(askOut.out));
const voteOut = cli('vote', '--board', `${B}/p/${SLUG}`, String(hItem.number));
assert.equal(voteOut.code, 0, voteOut.err);
const draft = cli('pledge', 'draft', '--board', `${B}/p/${SLUG}`, '--item', String(sItem.number), '--amount', '25', '--why', 'We would delete our chunking workaround once this ships.');
assert.equal(draft.code, 0, draft.err);
const link = draft.out.result.link;
assert.equal(new URL(link).origin, B);
assert.equal(draft.out.result.paid, false);
writeFileSync(join(SHOTS, 'agent-commands.txt'), [askOut, voteOut, draft].map((r) => JSON.stringify(r.out, null, 2) + '\n' + r.err).join('\n---\n'));
log('agent: asked for "Incremental parse API", voted on Plugin hooks, drafted a $25 pledge link');

// Nothing about money happened yet, and the agent's own token never reached B.
const audit0 = (await owner('GET', '/v1/audit')).json.result;
assert.equal(audit0.pledges.length, 0, 'drafting created no pledge');
const tokenUsedOnB = await fetch(`${B}/v1/whoami`, { headers: { authorization: `Bearer ${A_TRIAGE}` } }).then((r) => r.json());
assert.equal(tokenUsedOnB.principal, 'public', "A's token means nothing on B anyway");

// ─── The human opens the link ─────────────────────────────────────────────────────────────────
const human = await browser.newContext({ viewport: { width: 1200, height: 900 } });
const hp = await human.newPage();
hp.on('pageerror', (e) => errors.push(`human: ${e.message}`));
await hp.goto(link);
await hp.waitForSelector('.upf-origin-host');
assert.equal((await hp.textContent('.upf-origin-host')).trim(), new URL(B).host);
assert.match(await hp.textContent('.upf-agent-note'), /Your agent \(“e2e-coding-agent”\) suggested this because:\s*We would delete our chunking workaround/);
assert.equal(await hp.inputValue('input[name=amount]'), '25');
await hp.waitForTimeout(500);
assert.ok(hp.url().startsWith(link.split('?')[0]), 'the page waits for the human: no auto-submit');
assert.equal((await owner('GET', '/v1/audit')).json.result.pledges.length, 0, 'opening the link starts nothing');
await hp.screenshot({ path: `${SHOTS}/agents-1-review-desktop.png`, fullPage: true });
const phoneCtx = await browser.newContext({ viewport: { width: 375, height: 780 }, isMobile: true, hasTouch: true });
const pp = await phoneCtx.newPage();
await pp.goto(link);
await pp.waitForSelector('.upf-origin-host');
const over = await pp.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
assert.ok(over <= 0, `the review page overflows a phone by ${over}px`);
await pp.screenshot({ path: `${SHOTS}/agents-2-review-phone.png`, fullPage: true });
await phoneCtx.close();
log('human: the review page shows the origin, the item, the agent’s note and $25; nothing started');

// The human changes the amount to $30, then continues to checkout and saves a card.
await hp.fill('input[name=amount]', '30');
await hp.click('.upf-review-form button[data-rail=""]');
await hp.waitForURL(/\/checkout\/cs_test_/);
await hp.fill('input[name=email]', 'human-backer@example.test');
await hp.check('input[name=behavior][value=ok]');
await hp.click('button[value=save]');
await hp.waitForURL(/\/pledge\/done/);
await hp.waitForSelector('text=Nothing has been charged');
await hp.screenshot({ path: `${SHOTS}/agents-3-pledge-saved.png`, fullPage: true });
await new Promise((r) => setTimeout(r, 400));
const audit1 = (await owner('GET', '/v1/audit')).json.result;
assert.equal(audit1.pledges.length, 1);
assert.equal(audit1.pledges[0].amount_cents, 3000, 'the human’s amount, not the agent’s');
assert.equal(audit1.pledges[0].status, 'active');
log('human: chose $30 and saved a card on the fake Stripe; nothing charged');

// ─── B's maintainer sees it ───────────────────────────────────────────────────────────────────
const m = (await owner('GET', `/v1/projects/${SLUG}/agent-metrics?period=day`)).json.result;
assert.equal(m.totals.agent_requests, 1);
assert.equal(m.totals.agent_votes, 2, 'the request’s own vote and the vote on Plugin hooks');
assert.ok(m.totals.drafts_opened >= 2, 'desktop and phone opened it');
assert.equal(m.totals.draft_pledges_started, 1);
assert.equal(m.totals.draft_pledges_saved, 1);
assert.equal(m.totals.pledges_saved, 1);
assert.equal(text(m.agents[0].name), 'e2e-coding-agent');
assert.equal((await bAgent('GET', `/v1/projects/${SLUG}/agent-metrics`)).status, 403, 'owner-only');
await owner('POST', `/v1/projects/${SLUG}/tally`);
const boardJson = await (await fetch(`${B}/api/projects/${SLUG}`)).json();
assert.equal(boardJson.features.find((f) => f.id === hooks).agent_votes, 1, '"+1 from agents" on Plugin hooks');
const hooksRow = boardJson.features.find((f) => f.id === hooks);
assert.equal(hooksRow.interest ?? 0, 0, 'and no people');
await page.goto(`${B}/p/${SLUG}`);
await page.waitForSelector('text=+1 from agents');
await page.screenshot({ path: `${SHOTS}/agents-4-board-agent-counts.png`, fullPage: true });
await page.goto(`${B}/admin#/${SLUG}/money`);
await page.waitForSelector('h2:has-text("Agent demand")');
await page.locator('h2:has-text("Agent demand")').scrollIntoViewIfNeeded();
await page.screenshot({ path: `${SHOTS}/agents-5-money-agent-demand.png`, fullPage: true });
const ownerPhone = await browser.newContext({ viewport: { width: 375, height: 780 }, colorScheme: 'dark', storageState: await ctx.storageState(), isMobile: true, hasTouch: true });
const op = await ownerPhone.newPage();
await op.goto(`${B}/admin#/${SLUG}/money`);
await op.waitForSelector('h2:has-text("Agent demand")');
const over2 = await op.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
assert.ok(over2 <= 0, `the Money tab overflows a phone by ${over2}px`);
await op.screenshot({ path: `${SHOTS}/agents-6-money-agent-demand-phone.png`, fullPage: true });
await ownerPhone.close();
log(`B: metrics show 1 agent request, 2 agent votes, ${m.totals.drafts_opened} link opens, 1 pledge started and saved from a link; board shows +1 from agents`);

assert.deepEqual(errors, [], 'no page errors');
rmSync(work, { recursive: true, force: true });
await browser.close();
console.log(JSON.stringify({ ok: true, link, metrics: m.totals }, null, 1));
