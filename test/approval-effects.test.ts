import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { approve, attachFakeStripe, body, createTestApp, roadmapItem, v1, type TestApp } from './helpers';
import type { FakeStripe } from '../src/dev/fake-stripe';

// The passkey page says what the click will do, and the maintainer decides on those words. So each
// summary is checked against what the engine then does under the item's frozen terms.
let ctx: TestApp;
let fake: FakeStripe;
before(async () => {
  ctx = await createTestApp();
  fake = await attachFakeStripe(ctx);
});
after(async () => {
  await fake.close();
  await ctx.close();
});

const engine = async () => (await import('../src/pledges')).engine;
const pledgeStatus = async (id: string) => ((await import('../src/db')).db.prepare('SELECT status FROM pledges WHERE id = ?').get(id) as { status: string }).status;

/** A priced item whose frozen terms come from `funding`. */
async function priced(title: string, goalCents: number, funding: object = {}) {
  const { db } = await import('../src/db');
  db.prepare('UPDATE projects SET funding = ? WHERE id = ?').run(JSON.stringify({ shipUndoMinutes: 0, ...funding }), ctx.projectId);
  const id = await roadmapItem(ctx, title);
  (await engine()).acceptFeature(id, { goalCents, days: 30 });
  return id;
}
let ips = 0;
async function pledge(featureId: string, cents: number) {
  const res = await ctx.app.inject({ method: 'POST', url: `/api/features/${featureId}/pledge`, payload: { amount_cents: cents }, remoteAddress: `10.9.0.${++ips}` });
  assert.equal(res.statusCode, 200, res.body);
  const b = body<{ pledge_id: string; checkout_url: string }>(res);
  const session = b.checkout_url.split('/checkout/')[1];
  await fetch(`${fake.baseUrl}/checkout/${session}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: 'f@example.test', behavior: 'ok', action: 'save' }), redirect: 'manual' });
  await fake.idle();
  assert.equal(await pledgeStatus(b.pledge_id), 'active');
  return b.pledge_id;
}
const live = async (approvalId: string) => (await v1(ctx, 'GET', `/v1/approvals/${approvalId}`)).result.approval.live as { summary: string; changed_since_request: boolean };
const askShip = async (id: string) => (await v1(ctx, 'POST', `/v1/items/${id}/ship`, { url: 'https://example.com/release' })).approval!;

test('ship, all or nothing, goal not met: the page says every pledge is released, and that is what happens', async () => {
  const id = await priced('Short of its goal', 5000, { goalAllOrNothing: true });
  const p = await pledge(id, 1000);
  const asked = await askShip(id);
  const { summary } = await live(asked.id);
  assert.match(summary, /below its goal/);
  assert.match(summary, /nobody is charged/);
  assert.doesNotMatch(summary, /charge 1 pledges/);
  assert.equal((await approve(ctx, asked.id)).status, 'done');
  assert.equal(await pledgeStatus(p), 'released');
});

test('ship, all or nothing: an approval asked for below the goal is stale once the goal is met', async () => {
  const id = await priced('Reaches its goal late', 5000, { goalAllOrNothing: true });
  await pledge(id, 1000);
  const asked = await askShip(id);
  await pledge(id, 4000);
  const now = await live(asked.id);
  assert.match(now.summary, /charge 2 pledges, \$50 in total/);
  assert.equal(now.changed_since_request, true, 'it said nobody is charged; now everybody would be');
});

/** A company promises by invoice, through the public form (billing details and all). */
async function promise(featureId: string, cents: number) {
  const res = await ctx.app.inject({ method: 'POST', url: `/api/features/${featureId}/company-pledge`, payload: { amount_cents: cents, name: 'Co', email: 'ap@example.test' }, remoteAddress: `10.9.2.${++ips}` });
  assert.equal(res.statusCode, 200, res.body);
  return body<{ pledge_id: string }>(res).pledge_id;
}
const askAccept = async (id: string) => (await v1(ctx, 'POST', `/v1/pledges/${id}/accept-company`, {})).approval!;

test('all or nothing with company promises: accepting one says it counts toward the goal, and the ship says what reaches it', async () => {
  const id = await priced('Reached with a company', 30_000, { goalAllOrNothing: true, companyPledges: true });
  const c = await pledge(id, 1000);
  const p = await promise(id, 29_000);
  const before = await askShip(id);
  assert.match((await live(before.id)).summary, /below its goal \(\$10 of \$300; all or nothing\): nobody is charged/, 'not counted until accepted');
  const accepting = await askAccept(p);
  assert.match((await live(accepting.id)).summary, /It counts toward the item's all-or-nothing goal: \$10 of \$300 now, \$300 with it, so shipping would then charge the card pledges\./);
  assert.equal((await approve(ctx, accepting.id)).status, 'done');
  const now = await live(before.id);
  assert.equal(now.changed_since_request, true, 'it said nobody is charged; now everybody would be');
  assert.match(now.summary, /charge 1 pledges, \$10 in total.*Its all-or-nothing goal of \$300 is reached with \$290 of company promises, which are not paid yet\./);
  assert.match((await ctx.app.inject({ method: 'GET', url: `/r/${id}` })).body, /All or nothing: \$300 of the \$300 price is covered, company promises included\. If it ships below that, nobody is charged/);
  // The stale approval can't run: asked for again, with the words as they are now.
  const again = (await v1(ctx, 'POST', `/v1/items/${id}/ship`, { url: 'https://example.com/release-2' })).approval!;
  assert.equal((await approve(ctx, again.id)).status, 'done');
  await fake.idle();
  assert.equal(await pledgeStatus(c), 'collected');
  assert.equal(await pledgeStatus(p), 'invoiced');
});

test('all or nothing with company promises, still short: the page counts both, and both are released', async () => {
  const id = await priced('Short with a company', 40_000, { goalAllOrNothing: true, companyPledges: true });
  const c = await pledge(id, 1000);
  const p = await promise(id, 29_000);
  assert.equal((await approve(ctx, (await askAccept(p)).id)).status, 'done');
  const asked = await askShip(id);
  assert.match((await live(asked.id)).summary, /below its goal \(\$10 pledged and \$290 promised, of \$400; all or nothing\): nobody is charged or invoiced/);
  assert.equal((await approve(ctx, asked.id)).status, 'done');
  assert.deepEqual([await pledgeStatus(c), await pledgeStatus(p)], ['released', 'released']);
});

test('an item priced before promises counted: the page and the ship keep the rule its funders pledged under', async () => {
  const id = await priced('Priced before', 30_000, { goalAllOrNothing: true, companyPledges: true });
  const { db } = await import('../src/db');
  const terms = JSON.parse((db.prepare('SELECT terms FROM features WHERE id = ?').get(id) as { terms: string }).terms);
  delete terms.goalCountsPromises;
  db.prepare('UPDATE features SET terms = ? WHERE id = ?').run(JSON.stringify(terms), id);
  const c = await pledge(id, 1000);
  const p = await promise(id, 29_000);
  const accepting = await askAccept(p);
  assert.doesNotMatch((await live(accepting.id)).summary, /counts toward/);
  assert.equal((await approve(ctx, accepting.id)).status, 'done');
  assert.match((await ctx.app.inject({ method: 'GET', url: `/r/${id}` })).body, /All or nothing: \$10 of the \$300 price is covered by card pledges \(company promises don’t count here\)/);
  const asked = await askShip(id);
  assert.match((await live(asked.id)).summary, /below its goal \(\$10 of \$300; all or nothing\): nobody is charged/);
  assert.equal((await approve(ctx, asked.id)).status, 'done');
  assert.deepEqual([await pledgeStatus(c), await pledgeStatus(p)], ['released', 'released']);
});

test('ship with the provider keys missing, goal met: the page never says it is below its goal, and the item waits, listed for the owner like any other', async () => {
  const { db } = await import('../src/db');
  const { audit } = await import('../src/pledges');
  const { clearRails, configuredRails, registerRail } = await import('../src/rails');
  const rails = configuredRails();
  const seen: string[][] = [];
  try {
    for (const goalAllOrNothing of [true, false]) {
      const id = await priced(`Keys missing ${goalAllOrNothing}`, 5000, { goalAllOrNothing });
      const p = await pledge(id, 5000);
      db.prepare('UPDATE pledges SET livemode = 1 WHERE id = ?').run(p); // real money
      clearRails();
      const asked = await askShip(id);
      const { summary } = await live(asked.id);
      assert.doesNotMatch(summary, /below its goal/);
      assert.equal((await approve(ctx, asked.id)).status, 'done');
      await (await engine()).sweep();
      const row = db.prepare('SELECT status, last_error FROM pledges WHERE id = ?').get(p) as { status: string; last_error: string };
      seen.push([summary.replace(/^Mark .* shipped and/, 'shipped and'), row.status, row.last_error, ...audit().problems.filter((x) => x.includes(p)).map((x) => x.replace(p, 'P'))]);
      db.prepare("UPDATE pledges SET status = 'released' WHERE id = ?").run(p); // out of the other tests' way
      for (const r of rails) registerRail(r);
    }
  } finally {
    for (const r of rails) registerRail(r);
  }
  assert.deepEqual(seen[0], seen[1], 'an all-or-nothing item reads as any other');
  assert.deepEqual(seen[0].slice(1), ['active', 'rail_unavailable', 'pledge P is still active on a shipped request (the sweep resumes it)']);
});

test('ship below the goal without all or nothing still says it charges', async () => {
  const id = await priced('Goal is a signal', 5000);
  await pledge(id, 1000);
  const { summary } = await live((await askShip(id)).id);
  assert.match(summary, /charge 1 pledges, \$10 in total/);
});

test('extend under "release every pledge": the page says so, and that is what happens', async () => {
  const id = await priced('Extend releases', 5000, { deadlineExtension: 'release_all' });
  const p = await pledge(id, 1000);
  const asked = (await v1(ctx, 'POST', `/v1/items/${id}/extend`, { days: 5 })).approval!;
  const { summary } = await live(asked.id);
  assert.match(summary, /1 pledge.* released/);
  assert.doesNotMatch(summary, /are told and may cancel/);
  assert.equal((await approve(ctx, asked.id)).status, 'done');
  assert.equal(await pledgeStatus(p), 'released');
});

test('extend under "deadlines are final" is refused when asked, not after the passkey', async () => {
  const id = await priced('Never extended', 5000, { deadlineExtension: 'forbid' });
  const out = await v1(ctx, 'POST', `/v1/items/${id}/extend`, { days: 5 });
  assert.deepEqual([out.statusCode, out.error], [403, 'extension_not_allowed']);
});

test('extend by default still says funders are told and may cancel', async () => {
  const id = await priced('Extend keeps', 5000);
  await pledge(id, 1000);
  const { summary } = await live((await v1(ctx, 'POST', `/v1/items/${id}/extend`, { days: 5 })).approval!.id);
  assert.match(summary, /1 funders are told and may cancel/);
});

test('a match offer’s approval states the rule the engine applies: started by the end of a UTC day, saved within an hour', async () => {
  const id = await priced('Matched', 5000, { matching: true });
  const r = await ctx.app.inject({ method: 'POST', url: '/api/matches', payload: { feature_id: id, cap_cents: 10_000, ratio_pct: 100, per_pledge_cap_cents: 2500, days: 20, collect_by: 'card' }, remoteAddress: '10.9.1.1' });
  assert.equal(r.statusCode, 200, r.body);
  const poolId = body<{ pool_id: string }>(r).pool_id;
  const { MONEY_OPS } = await import('../src/approvals/money-ops');
  const summary = MONEY_OPS['pools.decline'].describe({ poolId }).summary;
  assert.match(summary, /pledges started by the end of \d+ \w+ \d{4} \(UTC\) whose card is saved within an hour after that/);
  assert.doesNotMatch(summary, /pledges saved by/);
});

test('every surface shows the board’s figure where promises count: admin list and search, README card, GitHub text, ranking', async () => {
  const id = await priced('Covered with a company', 40_000, { goalAllOrNothing: true, companyPledges: true });
  await pledge(id, 1000);
  assert.equal((await approve(ctx, (await askAccept(await promise(id, 29_000))).id)).status, 'done');
  const cards = await priced('More on cards alone', 40_000, { goalAllOrNothing: false, companyPledges: true });
  await pledge(cards, 2000);
  assert.equal((await approve(ctx, (await askAccept(await promise(cards, 30_000))).id)).status, 'done');

  const row = (rows: { id: string }[], it = id) => rows.find((x) => x.id === it) as unknown as Record<string, number>;
  const listed = (await v1(ctx, 'GET', `/v1/projects/${ctx.projectSlug}/items`)).result.items;
  assert.deepEqual([row(listed).pledged_cents, row(listed).covered_cents, row(listed, cards).covered_cents], [1000, 30_000, 2000]);
  const found = (await v1(ctx, 'GET', `/v1/items?project=${ctx.projectSlug}&sort=funded`)).result.items as { id: string }[];
  assert.deepEqual([row(found).covered_cents, row(found).percent, row(found, cards).percent], [30_000, 75, 5]);
  assert.ok(found.findIndex((x) => x.id === id) < found.findIndex((x) => x.id === cards), 'sorted by what covers the goal');
  const most = (await v1(ctx, 'GET', `/v1/items?project=${ctx.projectSlug}&fundedAtLeast=50`)).result.items as { id: string }[];
  assert.ok(most.some((x) => x.id === id) && !most.some((x) => x.id === cards));

  const board = body<{ features: { id: string }[] }>(await ctx.app.inject({ method: 'GET', url: `/api/projects/${ctx.projectSlug}` })).features;
  assert.equal(row(board).covered_cents, 30_000);
  assert.ok(board.findIndex((x) => x.id === id) < board.findIndex((x) => x.id === cards), 'ranked by it');
  const card = (await ctx.app.inject({ method: 'GET', url: `/card/${ctx.projectSlug}.svg` })).body;
  assert.match(card, /\$300 of \$400 covered, company promises included/);
  assert.match(card, /\$20 of \$400(?! covered)/, 'promises stay out where the terms don’t count them');
  const { statusCommentPayload, roadmapIssuePayload } = await import('../src/registry/vetted');
  assert.match(statusCommentPayload(id, 'https://b.example')!.body, /\$300 of \$400 covered, company promises included · charged only if this ships/);
  assert.match(statusCommentPayload(cards, 'https://b.example')!.body, /\$20 of \$400 pledged/);
  assert.match(roadmapIssuePayload(ctx.projectSlug, 'https://b.example')!.body, /\$300 of \$400 covered, company promises included/);
});
