import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { body, castVote, createTestApp, newRequest, PROJECT_SLUG, setVoting, voteRows, type TestApp } from './helpers';

// The batch: public numbers, the threshold (flag or promote), hold expiry, archiving, key expiry.
let ctx: TestApp;
before(async () => {
  ctx = await createTestApp();
});
after(async () => {
  await ctx.close();
});

const DAY = 86_400_000;
const later = (days: number) => new Date(Date.now() + days * DAY);
const tallyAt = async (now = new Date()) => (await import('../src/votes/tally')).tally(ctx.projectId, now);
const row = async (id: string) => {
  const { db } = await import('../src/db');
  return db.prepare('SELECT * FROM features WHERE id = ?').get(id) as Record<string, string | number | null>;
};
const board = async () => body<{ counts: { show: string[] }; features: Record<string, unknown>[] }>(await ctx.app.inject({ method: 'GET', url: `/api/projects/${PROJECT_SLUG}` }));
const decisions = async () => {
  const { decisions } = await import('../src/votes/moderation');
  return decisions(ctx.projectId) as unknown as { action: string; actor: string; subject_id: string }[];
};
/** n counted votes from n different networks. */
const votes = async (id: string, n: number, net = 1) => {
  for (let i = 0; i < n; i++) await castVote(ctx, id, { ip: `10.${net}.${i}.1` });
};

test('interest counts every vote, held ones too; counted votes are public only when the developer opts in (H1)', async () => {
  await setVoting(ctx, { proofs: [], graceVotesPerProfile: 1 });
  const id = await newRequest(ctx, 'Numbers');
  await castVote(ctx, id, { ip: '198.51.100.30' });
  await castVote(ctx, id, { ip: '198.51.100.30' }); // held: private-tab repeat
  await castVote(ctx, id, { ip: '198.51.100.31' });
  await tallyAt();
  const r = await row(id);
  assert.deepEqual([r.interest_count, r.vote_count], [3, 2]);
  let b = await board();
  assert.deepEqual(b.counts.show, ['interest']);
  const f = b.features.find((x) => x.id === id)!;
  assert.equal(f.interest, 3);
  assert.equal('votes' in f, false, 'counted votes beside interest would tell an attacker how many were held');
  const roster = body<{ projects: Record<string, unknown>[] }>(await ctx.app.inject({ method: 'GET', url: '/api/projects' })).projects[0];
  assert.equal('votes' in roster, false, 'nor may the roster’s sums');
  await setVoting(ctx, { proofs: [], graceVotesPerProfile: 1, publicCount: { show: ['interest', 'votes'] } });
  b = await board();
  assert.equal(b.features.find((x) => x.id === id)!.votes, 2);
  await setVoting(ctx, { proofs: [], publicCount: { show: ['interest'], round: 2 } });
  assert.equal((await board()).features.find((x) => x.id === id)!.interest, '2+', 'rounding hides the exact figure');
  const rounded = body<{ projects: Record<string, unknown>[] }>(await ctx.app.inject({ method: 'GET', url: '/api/projects' })).projects[0];
  assert.equal(rounded.interest, '2+', 'and the roster’s total doesn’t give it away');
});

test('the threshold flags a request for review by default, once, and never promotes it (H2)', async () => {
  await setVoting(ctx, { proofs: [], promoteAtVotes: 3 });
  const id = await newRequest(ctx, 'Reaches the threshold');
  await votes(id, 3, 20);
  const out = await tallyAt();
  assert.equal(out.flagged >= 1, true);
  assert.equal(out.promoted, 0);
  const r = await row(id);
  assert.equal(r.status, 'staged', 'still a community request');
  assert.ok(r.flagged_at);
  await tallyAt();
  assert.equal((await decisions()).filter((d) => d.subject_id === id && d.action === 'flag').length, 1, 'flagged once');
  assert.equal((await decisions()).find((d) => d.subject_id === id && d.action === 'flag')?.actor, 'auto');
});

test('with autoPromote on, the threshold promotes (unreviewed), within the weekly cap, and never re-promotes one sent back', async () => {
  const { db } = await import('../src/db');
  db.prepare("UPDATE features SET flagged_at = '2026-01-01T00:00:00Z' WHERE project_id = ?").run(ctx.projectId); // earlier tests' requests are already with the maintainer
  await setVoting(ctx, { proofs: [], promoteAtVotes: 2, autoPromote: true, maxAutoPromotionsPerWeek: 2 });
  const ids = [await newRequest(ctx, 'Auto one'), await newRequest(ctx, 'Auto two'), await newRequest(ctx, 'Auto three')];
  for (const [i, id] of ids.entries()) await votes(id, 2, 30 + i);
  const out = await tallyAt();
  assert.equal(out.promoted, 2, 'the weekly cap');
  const promoted = [];
  for (const id of ids) promoted.push(await row(id));
  const up = promoted.filter((r) => r.status === 'roadmap');
  assert.equal(up.length, 2);
  assert.ok(up.every((r) => r.promoted_by === 'auto' && r.reviewed_at === null), 'promoted, but its words are not vetted');
  const { unpromote } = await import('../src/votes/moderation');
  unpromote(String(up[0].id), 'maintainer');
  await tallyAt(later(8)); // a new week: the cap is free again
  assert.equal((await row(String(up[0].id))).status, 'staged', 'one the maintainer sent back stays back');
  await setVoting(ctx, { proofs: [] });
});

test('held input expires after 30 days; it never releases itself', async () => {
  await setVoting(ctx, { proofs: ['pow'] });
  const id = await newRequest(ctx, 'Expiring holds');
  await castVote(ctx, id, { ip: '10.40.0.1' }); // no proof: held
  await ctx.app.inject({ method: 'POST', url: `/api/features/${id}/comments`, payload: { body: 'held comment' }, remoteAddress: '10.40.0.2' });
  await tallyAt(later(29));
  assert.deepEqual((await voteRows(id)).map((r) => r.status), ['held']);
  const out = await tallyAt(later(31));
  assert.ok(out.expired >= 2);
  assert.deepEqual((await voteRows(id)).map((r) => r.status), ['expired']);
  await setVoting(ctx, { proofs: [] });
});

test('the abandon band (fewer counted votes than the band threshold, no money) is archived after its quiet period', async () => {
  await setVoting(ctx, { proofs: [], bandVotesThreshold: 3, archiveAfterDays: 90 });
  const quiet = await newRequest(ctx, 'Two votes, then silence');
  const busy = await newRequest(ctx, 'Three votes');
  await votes(quiet, 2, 50);
  await votes(busy, 3, 51);
  await tallyAt();
  const b = await board();
  assert.equal(b.features.find((f) => f.id === quiet)!.band, 'abandon');
  assert.equal(b.features.find((f) => f.id === busy)!.band, 'next');
  await tallyAt(later(91));
  assert.ok((await row(quiet)).archived_at, 'archived');
  assert.equal((await row(busy)).archived_at, null, 'has votes: kept');
  assert.equal((await board()).features.some((f) => f.id === quiet), false, 'off the public lists');
  await setVoting(ctx, { proofs: [] });
});

test('keys are forgotten when a request closes, is hidden or archived, and after 90 days on open ones (M11)', async () => {
  const { db } = await import('../src/db');
  const hidden = await newRequest(ctx, 'Hidden later');
  const open = await newRequest(ctx, 'Open for long');
  await castVote(ctx, hidden, { ip: '10.60.0.1' });
  await castVote(ctx, open, { ip: '10.60.0.2' });
  db.prepare('UPDATE features SET hidden = 1 WHERE id = ?').run(hidden);
  await tallyAt();
  assert.equal((await row(hidden)).vote_secret, null);
  assert.ok((await voteRows(hidden)).every((v) => v.network_key === null && v.profile_key === null));
  assert.ok((await voteRows(open)).every((v) => v.network_key !== null), 'an open request keeps fresh keys');
  await tallyAt(later(91));
  assert.ok((await voteRows(open)).every((v) => v.network_key === null && v.profile_key === null), 'but not for ever');
});
