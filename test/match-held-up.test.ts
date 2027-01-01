import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { approve, attachFakeStripe, body, createTestApp, maintainer, PROJECT_SLUG, roadmapItem, v1, type TestApp } from './helpers';
import type { FakeStripe } from '../src/dev/fake-stripe';

// U3 through the server: a match that a switched-off payment method would hold up for good, settled by
// the maintainer's passkey. The engine's own rules are in core-pools.test.ts.
let ctx: TestApp;
let fake: FakeStripe;
before(async () => {
  ctx = await createTestApp({ funding: { shipUndoMinutes: 0, matching: true } });
  fake = await attachFakeStripe(ctx);
});
after(async () => {
  await fake.close();
  await ctx.close();
});

const DAY = 86_400_000;
let ips = 0;
const pub = (url: string, payload: object) => ctx.app.inject({ method: 'POST', url, payload, remoteAddress: `10.8.0.${++ips}` });
const sweepAt = (ms: number) => maintainer(ctx, 'POST', '/v1/sweep', { now: new Date(Date.now() + ms).toISOString() }, 'owner');
const pledgeRow = async (id: string) => (await import('../src/db')).db.prepare('SELECT * FROM pledges WHERE id = ?').get(id) as Record<string, string | number | null>;
const matchesOf = async (poolId: string) => (await import('../src/db')).db.prepare('SELECT * FROM pledges WHERE pool_id = ?').all(poolId) as Record<string, string | number | null>[];
async function saveCard(url: string) {
  await fetch(`${fake.baseUrl}/checkout/${url.split('/checkout/')[1]}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: 'backer@example.test', behavior: 'ok', action: 'save' }), redirect: 'manual' });
  await fake.idle();
}
async function pledge(featureId: string, cents: number) {
  const b = body<{ pledge_id: string; checkout_url: string }>(await pub(`/api/features/${featureId}/pledge`, { amount_cents: cents }));
  await saveCard(b.checkout_url);
  return b.pledge_id;
}

test('U3: a match held up by a switched-off payment method settles only on the maintainer’s passkey, which names each pledge left out and the effect', async () => {
  const { engine } = await import('../src/pledges');
  const id = await roadmapItem(ctx, 'Held up');
  engine.acceptFeature(id, { goalCents: 100_000 });
  const offered = body<{ pool_id: string; checkout_url: string }>(await pub('/api/matches', { feature_id: id, cap_cents: 10_000, ratio_pct: 100, per_pledge_cap_cents: 2500, days: 20, collect_by: 'card' }));
  await saveCard(offered.checkout_url);
  const o = { id: offered.pool_id };
  assert.equal((await approve(ctx, (await v1(ctx, 'POST', `/v1/matches/${o.id}/accept`, {})).approval!.id)).status, 'done');
  await pledge(id, 2000);
  // A PayPal pledge from when PayPal was on; this server has no PayPal now.
  const { db } = await import('../src/db');
  const stuck = await pledge(id, 1500);
  db.prepare("UPDATE pledges SET rail = 'paypal' WHERE id = ?").run(stuck);
  const list = async () => (await v1(ctx, 'GET', `/v1/projects/${PROJECT_SLUG}/match-offers`, undefined, ctx.owner)).result.pools.find((p: { id: string }) => p.id === o.id);
  assert.deepEqual((await list()).held_up, [], 'not shipped yet');
  assert.equal((await v1(ctx, 'POST', `/v1/matches/${o.id}/settle-without`, { item: id })).error, 'match_not_held_up');
  // A match covers items shipped strictly after it was accepted (to the second).
  db.prepare('UPDATE match_pools SET accepted_at = ? WHERE id = ?').run(new Date(Date.now() - 60_000).toISOString().slice(0, 19) + 'Z', o.id);
  await engine.shipFeature(id, 'https://example.com/held');
  for (const h of [2, 30 * 24]) await sweepAt(h * 3_600_000);
  await fake.idle();
  await sweepAt(31 * DAY);
  assert.equal((await pledgeRow(stuck)).status, 'active');
  assert.deepEqual(await matchesOf(o.id), [], 'nothing settles by itself');
  assert.deepEqual((await list()).held_up, [{ feature_id: id, pledges: 1, match_cents: 2000 }]);

  // A charge that had started when the method went off may have gone through: never settled without it, and the owner is told why.
  assert.deepEqual((await list()).waiting_on_charge, []);
  db.prepare("UPDATE pledges SET status = 'charging', charge_attempted_at = ? WHERE id = ?").run(new Date().toISOString(), stuck);
  assert.deepEqual([(await list()).held_up, (await list()).waiting_on_charge], [[], [{ feature_id: id, pledges: 1 }]]);
  assert.equal((await v1(ctx, 'POST', `/v1/matches/${o.id}/settle-without`, { item: id })).error, 'match_not_held_up');
  db.prepare("UPDATE pledges SET status = 'active', charge_attempted_at = NULL WHERE id = ?").run(stuck);
  const ask = async () => (await v1(ctx, 'POST', `/v1/matches/${o.id}/settle-without`, { item: id })).approval!;
  const asked = await ask();
  assert.equal(asked.tier, 'passkey');
  const live = (await v1(ctx, 'GET', `/v1/approvals/${asked.id}`)).result.approval.live as { summary: string; details: { left_out: string } };
  assert.match(live.summary, new RegExp(`without 1 pledge that can't be charged because PayPal is switched off on this server: \\$15 by PayPal \\(pledge ${stuck}\\)\\. The sponsor is charged \\$20 now, for the pledges already collected; with it collected it would have been \\$35, so the match is \\$15 less\\. This is final`));
  assert.equal(live.details.left_out, `$15 by PayPal (pledge ${stuck})`);
  assert.ok(!JSON.stringify(live).includes('backer@example.test'));
  assert.deepEqual(await matchesOf(o.id), [], 'asking settles nothing');
  // The amount moved after it was asked for: that approval no longer runs.
  db.prepare('UPDATE pledges SET amount_cents = 1600 WHERE id = ?').run(stuck);
  assert.notEqual((await approve(ctx, asked.id)).status, 'done');
  assert.deepEqual(await matchesOf(o.id), []);
  db.prepare('UPDATE pledges SET amount_cents = 1500 WHERE id = ?').run(stuck);
  const done = await approve(ctx, asked.id); // as it was asked for again
  assert.equal(done.status, 'done', JSON.stringify(done));
  await fake.idle();
  const [m, ...more] = await matchesOf(o.id);
  assert.deepEqual([more.length, m.amount_cents, m.status, [...fake.state.payment_intents.values()].filter((i) => (i.metadata as Record<string, string>)?.pledge_id === m.id).length], [0, 2000, 'collected', 1]);
  assert.equal((await pledgeRow(stuck)).status, 'active', 'the pledge itself is untouched');
  assert.deepEqual((await list()).held_up, []);
  assert.equal((await v1(ctx, 'POST', `/v1/matches/${o.id}/settle-without`, { item: id })).error, 'match_not_held_up');
});
