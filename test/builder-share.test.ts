import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { approve, attachFakeStripe, body, createTestApp, v1, type TestApp } from './helpers';
import { startFakeGitHub, type FakeGitHub } from '../src/dev/fake-github';
import type { FakeStripe } from '../src/dev/fake-stripe';
import { connectGitHub, deliverInto, writtenByApp } from './github-helpers';

// The builder's share (src/claims/share.ts): promised before anyone starts, owed from what was really
// collected, paid by hand, and decided by an outside reviewer when a builder is skipped.
let ctx: TestApp;
let gh: FakeGitHub;
let stripe: FakeStripe;
const REPO = 'octo-dev/kiln';
const DAY = 86_400_000;

before(async () => {
  gh = await startFakeGitHub({ deliver: deliverInto(() => ctx) });
  ctx = await createTestApp({
    env: { UPFUND_GITHUB_API: gh.origin, UPFUND_GITHUB_WEB: gh.origin, UPFUND_SECRET: 'test-upfund-secret-0123456789-abcdefghijklmnop', UPFUND_WEBHOOK_URL: 'https://hooks.example.test', RATE_LIMIT_MAX: '1000' },
  });
  stripe = await attachFakeStripe(ctx);
  await connectGitHub(ctx, gh, ['kiln']);
  assert.equal((await v1(ctx, 'POST', '/v1/projects', { slug: 'kiln', name: 'Kiln', repoUrl: `https://github.com/${REPO}` }, ctx.owner)).status, 'done');
  assert.equal((await v1(ctx, 'POST', '/v1/projects/kiln/github', { sync: true }, ctx.owner)).status, 'done');
});
after(async () => {
  await ctx.close();
  await gh.close();
  await stripe.close();
});
beforeEach(async () => {
  gh.writes.length = 0;
  (await db()).prepare('DELETE FROM tracker_writes').run();
});

const db = async () => (await import('../src/db')).db;
const drain = async () => (await import('../src/trackers/outbox')).drain();
const sync = () => v1(ctx, 'POST', '/v1/github/sync', { project: 'kiln' }, ctx.owner);
const page = async (path: string) => (await ctx.app.inject({ method: 'GET', url: path })).body;
const said = (issue: number) => gh.repo(REPO).issues[issue - 1].comments.filter((c) => c.performed_via_github_app).map((c) => c.body.replace(/<!--.*?-->\n?/g, '').replace(/\u200d/g, '')).join('\n');
const say = async (issue: number, by: string, text: string) => {
  await gh.act.comment(REPO, issue, by, text);
  await drain();
};
/** The maintainer's agent asks, the maintainer approves with their passkey. */
async function approved(url: string, payload: object) {
  const asked = await v1(ctx, 'POST', url, payload);
  if (asked.statusCode !== 202) return asked;
  const r = await approve(ctx, asked.approval!.id);
  assert.equal(r.status, 'done', JSON.stringify(r));
  return asked;
}
let n = 0;
/** A priced item on its own issue, with a 70% share decided by @umpire. */
async function paidItem(o: { share?: number | null } = {}) {
  (await db()).prepare('DELETE FROM tracker_writes').run(); // GitHub's budget for new issues, and Upfund's own pace, unspent
  gh.writes.length = 0;
  const made = await v1(ctx, 'POST', '/v1/projects/kiln/items', { title: `Paid item ${++n}`, body: 'What done looks like.' }, ctx.owner);
  const id = (made.result.id ?? made.result.item?.id) as string;
  await v1(ctx, 'POST', `/v1/items/${id}/publish-issue`, {}, ctx.owner);
  await drain(); // another drain may have been running: then it was only queued
  const { number: issue } = (await db()).prepare('SELECT number FROM tracker_links WHERE feature_id = ?').get(id) as { number: number };
  await approved(`/v1/items/${id}/accept`, { goalUsd: 50 });
  if (o.share !== null) {
    const set = await approved(`/v1/items/${id}/builder-share`, { percent: o.share ?? 70, reviewer: '@umpire' });
    assert.equal(set.statusCode, 202, JSON.stringify(set));
  }
  return { id, issue };
}
const shareNow = async (id: string) => ((await import('../src/render/data')).itemData(id) as any).item.builder_share;
const live = async (id: string) => (await v1(ctx, 'GET', `/v1/projects/kiln/claims?item=${id}`)).result.claims as any[];
let ips = 0;
async function pledge(id: string, cents: number, behavior = 'ok') {
  const b = body<{ checkout_url: string }>(await ctx.app.inject({ method: 'POST', url: `/api/features/${id}/pledge`, payload: { amount_cents: cents }, remoteAddress: `10.7.0.${++ips}` }));
  await fetch(`${stripe.baseUrl}/checkout/${b.checkout_url.split('/checkout/')[1]}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: `b${ips}@example.test`, behavior, action: 'save' }), redirect: 'manual' });
  await stripe.idle();
}
/** Ship for good: the undo window is over and the cards are charged. */
async function ship(id: string) {
  const asked = await approved(`/v1/items/${id}/ship`, { url: 'https://example.com/release' });
  const d = await db();
  d.prepare("UPDATE features SET charge_after = ? WHERE id = ? AND status = 'shipping'").run(new Date(Date.now() - 1000).toISOString(), id);
  await (await import('../src/pledges')).engine.settleShip(id);
  await stripe.idle();
  await sync();
  await drain();
  return asked;
}
const open = (issue: number, user: string, o: { draft?: boolean } = {}) => gh.act.openIssue(REPO, { title: 'Work', body: `Closes #${issue}`, user, pull: { files: [`src/${user}-${issue}.ts`], draft: o.draft } });

test('the whole path: promised, claimed, merged, shipped, paid by hand, confirmed by the builder', async () => {
  const it = await paidItem();
  assert.match(await page(`/r/${it.id}`), /whoever claims this and gets their pull request merged is owed 70% of what the pledges collect[\s\S]*the builder isn’t paid[\s\S]*@umpire decides/);
  assert.match(await page('/p/kiln'), /70% of the pledges goes to/);
  const brief = await page(`/r/${it.id}/brief.md`);
  assert.match(brief, /## What you are paid[\s\S]*If it never ships, nobody is charged and you are not paid/);
  await pledge(it.id, 3000);
  await pledge(it.id, 2001);
  await say(it.issue, 'alice', '/upfund claim');
  assert.match(said(it.issue), /Your share: 70% of what the pledges collect/);
  const pr = await open(it.issue, 'alice');
  await gh.act.merge(REPO, pr.number);
  assert.equal((await shareNow(it.id)).owed_cents, null, 'nothing is owed before it ships');
  assert.match(await page(`/r/${it.id}`), /@alice is owed 70% of what the pledges collect when this ships/);
  await ship(it.id);
  const s = await shareNow(it.id);
  assert.deepEqual([s.owed_to, s.owed_cents, s.paid], ['alice', 3500, null], '70% of $50.01, rounded down to the cent');
  assert.match(said(it.issue), /@alice is owed \$35 \(70% of what was collected\)/);
  // Confirming a payment nobody recorded does nothing; nor does anyone else confirming it.
  await say(it.issue, 'alice', '/upfund paid');
  assert.equal((await shareNow(it.id)).paid, null);
  const asked = await approved(`/v1/items/${it.id}/builder-paid`, { paidUsd: 33.25 });
  assert.match(asked.approval!.effect, /you have paid @alice \$33\.25 in all.*Their share is \$35 before card fees.*Upfund sends nothing/);
  await say(it.issue, 'bob', '/upfund paid');
  assert.match(await page(`/r/${it.id}`), /The maintainer says they have paid \$33\.25\. @alice hasn’t confirmed it yet/);
  await say(it.issue, 'alice', '/upfund paid');
  assert.equal((await shareNow(it.id)).paid.confirmed, true);
  // A new figure is a new claim about money: it needs confirming again.
  await approved(`/v1/items/${it.id}/builder-paid`, { paidUsd: 34 });
  assert.equal((await shareNow(it.id)).paid.confirmed, false);
  // Their merged work can't be un-credited while the share is owed for it.
  assert.equal((await v1(ctx, 'POST', `/v1/claims/${(await live(it.id))[0].id}/release`, {}, ctx.owner)).error, 'share_owed');
  const r = await v1(ctx, 'GET', '/v1/projects/kiln/track-record');
  assert.match(JSON.stringify(r.result), /\$34 paid to builders of \$35 owed before card fees/);
});

test('a declined card is not counted: the share is of what was collected', async () => {
  const it = await paidItem();
  await pledge(it.id, 2000);
  await pledge(it.id, 3000, 'decline');
  await say(it.issue, 'alice', '/upfund claim');
  await gh.act.merge(REPO, (await open(it.issue, 'alice')).number);
  await ship(it.id);
  assert.equal((await shareNow(it.id)).owed_cents, 1400, '70% of the $20 that went through');
});

test('skipped: the builder’s pull request is closed and the item ships anyway; the named reviewer decides', async () => {
  const it = await paidItem();
  await pledge(it.id, 4000);
  await say(it.issue, 'carol', '/upfund claim');
  const pr = await open(it.issue, 'carol');
  await say(it.issue, 'carol', '/upfund dispute');
  assert.match(said(it.issue), /@carol, this hasn’t shipped/);
  await gh.act.close(REPO, pr.number, 'not_planned', 'octo-dev');
  const asked = await ship(it.id);
  assert.match(asked.approval!.effect, /@carol is building it for 70% and their pull request isn't merged.*@umpire/, 'the maintainer is warned before approving');
  assert.match(await page(`/r/${it.id}`), /70%, owed to nobody/);
  // Only someone who built for it may ask, and nobody but the reviewer may answer.
  await say(it.issue, 'mallory', '/upfund dispute');
  assert.match(said(it.issue), /@mallory, only someone who claimed this and opened a pull request/);
  const claimed = (await db()).prepare('SELECT id FROM builder_disputes WHERE feature_id = ?').all(it.id);
  assert.equal(claimed.length, 0);
  await say(it.issue, 'carol', '/upfund dispute');
  assert.match(said(it.issue), new RegExp(`@umpire, you were named to decide[\\s\\S]*/upfund decide builder`));
  assert.match(said(it.issue), new RegExp(`pull request #${pr.number}`), 'closing it didn’t erase it');
  for (const who of ['octo-dev', 'carol', 'mallory']) await say(it.issue, who, '/upfund decide builder');
  assert.equal((await shareNow(it.id)).questions[0].decision, null, 'silence, and everyone else, decides nothing');
  assert.equal((await v1(ctx, 'POST', `/v1/items/${it.id}/builder-paid`, { paidUsd: 5 })).error, 'owed_to_nobody');
  await say(it.issue, 'Umpire', '/upfund decide builder');
  const s = await shareNow(it.id);
  assert.deepEqual([s.owed_to, s.owed_cents, s.questions[0].decision], ['carol', 2800, 'builder']);
  await say(it.issue, 'umpire', '/upfund decide maintainer');
  assert.equal((await shareNow(it.id)).questions[0].decision, 'builder', 'an answer stands');
  assert.match(await page(`/r/${it.id}`), /@umpire decided it is theirs/);
  assert.match(JSON.stringify((await v1(ctx, 'GET', '/v1/projects/kiln/track-record')).result), /1 builder asked the reviewer for a decision/);
  assert.doesNotMatch(writtenByApp(gh, REPO), /(^|[^\u200d`\w/])@(carol|mallory)\b/m, 'nobody is notified by accident');
});

test('the reviewer can decide for the maintainer, and it still works with claims switched off', async () => {
  const it = await paidItem();
  await say(it.issue, 'dave', '/upfund claim');
  await open(it.issue, 'dave');
  const [c] = await live(it.id);
  assert.equal((await v1(ctx, 'POST', `/v1/claims/${c.id}/release`, {}, ctx.owner)).status, 'done', 'the maintainer may end the claim');
  await ship(it.id);
  assert.equal((await v1(ctx, 'POST', '/v1/projects/kiln/github', { claims: false }, ctx.owner)).status, 'done');
  await say(it.issue, 'dave', '/upfund dispute');
  await say(it.issue, 'umpire', '/upfund decide maintainer');
  assert.equal((await v1(ctx, 'POST', '/v1/projects/kiln/github', { claims: true }, ctx.owner)).status, 'done');
  const s = await shareNow(it.id);
  assert.deepEqual([s.owed_to, s.questions[0].decision], [null, 'maintainer']);
  assert.match(said(it.issue), /@umpire decided the builder’s share doesn’t belong to @dave/);
});

test('who may claim: an account 30 days old, not the reviewer, and one at a time whatever the settings say', async () => {
  const it = await paidItem();
  gh.joined.set('newbie', new Date(Date.now() - 5 * DAY).toISOString());
  await say(it.issue, 'newbie', '/upfund claim');
  await open(it.issue, 'newbie', { draft: true });
  await say(it.issue, 'umpire', '/upfund claim');
  assert.deepEqual(await live(it.id), []);
  assert.match(said(it.issue), /@newbie, this one has a builder’s share, so it takes a GitHub account at least 30 days old/);
  assert.match(said(it.issue), /@umpire, you decide who/);
  assert.equal((await v1(ctx, 'POST', `/v1/items/${it.id}/claims`, { login: 'umpire' }, ctx.owner)).error, 'is_reviewer');
  await v1(ctx, 'POST', '/v1/projects/kiln/github', { claimsPerItem: 3 }, ctx.owner);
  await say(it.issue, 'alice', '/upfund claim');
  await say(it.issue, 'bob', '/upfund claim');
  await v1(ctx, 'POST', '/v1/projects/kiln/github', { claimsPerItem: 1 }, ctx.owner);
  assert.deepEqual((await live(it.id)).map((c) => c.login), ['alice']);
});

test('a ready pull request stops the lease running: the wait is the maintainer’s', async () => {
  const it = await paidItem();
  await say(it.issue, 'alice', '/upfund claim');
  const pr = await open(it.issue, 'alice', { draft: true });
  const left = async () => Math.round((Date.parse((await live(it.id))[0].expiresAt) - Date.now()) / DAY);
  assert.equal(await left(), 14);
  await gh.act.ready(REPO, pr.number);
  assert.equal(await left(), 60);
});

test('the terms are fixed once someone builds on them, and the maintainer alone sets them', async () => {
  const it = await paidItem({ share: null });
  const set = (p: object) => v1(ctx, 'POST', `/v1/items/${it.id}/builder-share`, p);
  assert.equal((await set({ percent: 70 })).error, 'reviewer_required');
  assert.equal((await set({ percent: 70, reviewer: 'octo-dev' })).error, 'reviewer_is_owner');
  assert.equal((await set({ percent: 70, reviewer: 'not--ok--' })).error, 'bad_handle');
  const asked = await set({ percent: 60, reviewer: 'umpire' });
  assert.equal(asked.statusCode, 202, 'an agent can only ask');
  assert.equal(await shareNow(it.id), null);
  // Someone claims it before the maintainer answers: too late to add terms under them.
  await say(it.issue, 'alice', '/upfund claim');
  assert.notEqual((await approve(ctx, asked.approval!.id)).status, 'done');
  assert.equal(await shareNow(it.id), null);
  await say(it.issue, 'alice', '/upfund release');
  await approved(`/v1/items/${it.id}/builder-share`, { percent: 60, reviewer: 'umpire' });
  await say(it.issue, 'bob', '/upfund claim');
  assert.equal((await set({ percent: 10, reviewer: 'umpire' })).error, 'share_locked');
  await open(it.issue, 'bob');
  await v1(ctx, 'POST', `/v1/claims/${(await live(it.id))[0].id}/release`, {}, ctx.owner);
  assert.equal((await set({ percent: 0 })).error, 'share_locked', 'ending their claim doesn’t free the terms: their work has been seen');
  const other = await paidItem();
  await approved(`/v1/items/${other.id}/builder-share`, { percent: 0 });
  assert.equal(await shareNow(other.id), null, 'nobody started, so it can go');
});

test('an item with no public issue can’t promise a share: there would be nowhere to claim or ask', async () => {
  const made = await v1(ctx, 'POST', '/v1/projects/kiln/items', { title: 'No issue' }, ctx.owner);
  const id = made.result.id ?? made.result.item?.id;
  assert.equal((await v1(ctx, 'POST', `/v1/items/${id}/builder-share`, { percent: 50, reviewer: 'umpire' })).error, 'needs_public_issue');
});
