import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { attachFakeStripe, body, createTestApp, ORIGIN, pricedItem, roadmapItem, type TestApp } from './helpers';
import type { FakeStripe } from '../src/dev/fake-stripe';

// A pledge link an agent drafted opens a review page for its human: the deployment's origin first,
// the item in the maintainer's words, the agent's note marked as the agent's, an editable amount
// within the board's bounds, then the normal checkout. The link can't change the item or the
// payee, never submits by itself, and a pledge started from it is marked agent_draft.
let ctx: TestApp;
let fake: FakeStripe;
let priced: string;
before(async () => {
  ctx = await createTestApp();
  fake = await attachFakeStripe(ctx);
  priced = await pricedItem(ctx, 'Offline sync', 400);
});
after(async () => {
  await fake.close();
  await ctx.close();
});

const NAV = { 'sec-fetch-dest': 'document' };
const page = (url: string, headers: Record<string, string> = NAV) => ctx.app.inject({ method: 'GET', url, headers });
const opened = async () => {
  const { db } = await import('../src/db');
  return Number((db.prepare("SELECT COUNT(*) AS n FROM agent_events WHERE kind = 'draft_opened'").get() as { n: number }).n);
};

test('the review screen: origin first, the maintainer’s words, the agent’s note as the agent’s, the amount filled in', async () => {
  const before = await opened();
  const note = 'Our importer needs this <script>alert(1)</script>';
  const res = await page(`/r/${priced}/pledge?amount=25&agent=helper-bot&note=${encodeURIComponent(note)}`);
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['content-security-policy']), /script-src 'self'/);
  assert.equal(res.headers['referrer-policy'], 'strict-origin-when-cross-origin', 'checkout sees this origin, never the note');
  const html = res.body;
  const host = new URL(ORIGIN).host;
  assert.ok(html.indexOf(`<strong>${host}</strong>`) > 0 && html.indexOf(`<strong>${host}</strong>`) < html.indexOf('<h1>Review a pledge'), 'the origin comes before anything else');
  assert.match(html, /Offline sync/);
  assert.match(html, /Your agent \(“helper-bot”\) suggested this because:/);
  assert.match(html, /<blockquote>Our importer needs this<\/blockquote>/, 'markup (and a script inside it) is stripped from the note');
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /Written by your agent, not by the maintainer or by Upfund/);
  assert.match(html, /name="amount" min="5" max="1000" step="1" value="25"/);
  assert.match(html, /data-origin="agent_draft" data-agent="helper-bot"/);
  assert.match(html, /How pledging works/);
  assert.doesNotMatch(html, /<form[^>]*action=/, 'nothing posts without the page script and a click');
  assert.equal(await opened(), before + 1, 'opened in a browser: counted');

  await page(`/r/${priced}/pledge?amount=25&agent=helper-bot`, {});
  assert.equal(await opened(), before + 1, 'a link preview (no Sec-Fetch-Dest: document) is not counted');
  await page(`/r/${priced}/pledge`);
  assert.equal(await opened(), before + 1, 'and neither is the page without a draft');
});

test('the link can’t change the item or the payee; the amount must be within the board’s bounds', async () => {
  const other = await pricedItem(ctx, 'Something else', 50);
  const res = await page(`/r/${priced}/pledge?amount=25&note=x&id=${other}&feature=${other}&rail=other&payee=acct_evil&success_url=https%3A%2F%2Fevil.example&account=acct_evil`);
  const html = res.body;
  assert.match(html, new RegExp(`<form class="pledge[^"]*" data-id="${priced}"`));
  assert.ok(!html.includes(other), 'the other item appears nowhere');
  assert.ok(!/acct_evil|evil\.example/.test(html), 'no payee or return address from the link');

  for (const [amount, shown] of [['1', '1'], ['999999', '999999'], ['12.5', '12.5'], ['-5', '5'], ['abc', '?']] as const) {
    const r = (await page(`/r/${priced}/pledge?amount=${amount}&note=x`)).body;
    assert.doesNotMatch(r, /name="amount"[^>]*value=/, `${amount}: not pre-filled`);
    assert.ok(r.includes(`Your agent suggested $${shown}, which this board can’t take`), `${amount}: says so`);
  }

  // And the server enforces the bounds whatever the page sent.
  const tooMuch = await ctx.app.inject({ method: 'POST', url: `/api/features/${priced}/pledge`, payload: { amount_cents: 99_999_900, origin: 'agent_draft' }, remoteAddress: '192.0.2.10' });
  assert.equal(tooMuch.statusCode, 400);
  assert.equal(body<{ error: string }>(tooMuch).error, 'amount_out_of_range');

  const unpriced = await roadmapItem(ctx, 'Not priced');
  assert.match((await page(`/r/${unpriced}/pledge?amount=25&note=x`)).body, /isn’t taking pledges right now/);
  assert.equal((await page('/r/no-such-item/pledge?amount=25')).statusCode, 404);
});

test('a pledge started from the link is recorded as agent_draft with the agent’s name, through the fake Stripe flow', async () => {
  const start = await ctx.app.inject({
    method: 'POST',
    url: `/api/features/${priced}/pledge`,
    payload: { amount_cents: 2500, origin: 'agent_draft', agent: 'helper-bot' },
    remoteAddress: '192.0.2.20',
  });
  assert.equal(start.statusCode, 200, start.body);
  const b = body<{ pledge_id: string; checkout_url: string }>(start);
  const session = b.checkout_url.split('/checkout/')[1];
  const saved = await fetch(`${fake.baseUrl}/checkout/${session}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: 'backer@example.test', behavior: 'ok', action: 'save' }),
    redirect: 'manual',
  });
  assert.equal(saved.status, 303);
  await fake.idle();
  const { db } = await import('../src/db');
  const row = { ...(db.prepare('SELECT status, origin, agent_name, amount_cents FROM pledges WHERE id = ?').get(b.pledge_id) as Record<string, unknown>) };
  assert.deepEqual(row, { status: 'active', origin: 'agent_draft', agent_name: 'helper-bot', amount_cents: 2500 });

  // A normal pledge carries no marker.
  const plain = await ctx.app.inject({ method: 'POST', url: `/api/features/${priced}/pledge`, payload: { amount_cents: 1000 }, remoteAddress: '192.0.2.21' });
  const p = db.prepare('SELECT origin, agent_name FROM pledges WHERE id = ?').get(body<{ pledge_id: string }>(plain).pledge_id) as Record<string, unknown>;
  assert.equal(p.origin, null);
  assert.equal(p.agent_name, null);
});

test('agents.metrics: owner-only counts of agent requests, votes and pledge links beside every pledge, per item and period', async () => {
  const { db } = await import('../src/db');
  // An agent vote on the priced item, and an agent's request.
  await ctx.app.inject({ method: 'POST', url: `/api/features/${priced}/vote`, remoteAddress: '192.0.2.40', headers: { 'upfund-agent': 'helper-bot' }, payload: { token: 'agent-metrics-1' } });
  await ctx.app.inject({ method: 'POST', url: '/api/projects/test-project/features', remoteAddress: '192.0.2.41', headers: { 'upfund-agent': 'helper-bot' }, payload: { title: 'Agent asks for CSV import', token: 'agent-metrics-2' } });

  const day = () => new Date().toISOString().slice(0, 10);
  const [today, last] = [day(), (db.prepare('SELECT MAX(created_at) AS at FROM votes').get() as { at: string }).at.slice(0, 10)];
  const refused = await ctx.app.inject({ method: 'GET', url: '/v1/projects/test-project/agent-metrics', headers: { authorization: `Bearer ${ctx.apiKey}` } });
  assert.equal(refused.statusCode, 403, 'an agent token never reads it');
  const res = await ctx.app.inject({ method: 'GET', url: '/v1/projects/test-project/agent-metrics?period=day', headers: ctx.owner });
  assert.equal(res.statusCode, 200, res.body);
  const m = body<{ result: any }>(res).result;
  const pledged = Number((db.prepare("SELECT COUNT(*) AS n FROM pledges WHERE livemode = 0").get() as { n: number }).n);
  const saved = Number((db.prepare("SELECT COUNT(*) AS n FROM pledges WHERE livemode = 0 AND activated_at IS NOT NULL").get() as { n: number }).n);
  assert.deepEqual(m.totals, {
    agent_requests: 1,
    agent_votes: 2, // the vote above, and the request's own first vote
    drafts_opened: await opened(), // every browser open of a drafted link in this file
    draft_pledges_started: 1,
    draft_pledges_saved: 1,
    pledges_started: pledged,
    pledges_saved: saved,
  });
  assert.equal(m.periods[0].period, last, 'the newest day anything happened on, first');
  assert.ok(last <= today && last >= new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), 'a UTC day');
  const item = m.items.find((i: { id: string }) => i.id === priced);
  assert.ok(item.drafts_opened >= 1);
  assert.equal(item.draft_pledges_saved, 1);
  assert.equal(item.agent_votes, 1);
  assert.deepEqual(m.agents[0].name, { untrusted: { text: 'helper-bot', author: 'public' } }, 'a self-declared name is a stranger’s words');
  assert.ok(!res.body.includes('backer@example.test'), 'counts only: no funder details');

  const { bucket } = await import('../src/agents/metrics');
  assert.equal(bucket('2026-10-04T12:00:00Z', 'week'), '2026-W40');
  assert.equal(bucket('2027-01-01T00:00:00Z', 'week'), '2026-W53');
  assert.equal(bucket('2026-10-04T12:00:00Z', 'month'), '2026-10');
});
