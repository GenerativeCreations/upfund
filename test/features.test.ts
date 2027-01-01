import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { body, castVote, createTestApp, newRequest, PROJECT_SLUG, setVoting, voteRows, type TestApp } from './helpers';

let ctx: TestApp;
before(async () => {
  ctx = await createTestApp();
});
after(async () => {
  await ctx.close();
});

type Feature = { id: string; title: string; status: string };

test('POST /api/projects/:slug/features creates a staged community request', async () => {
  const res = await ctx.app.inject({
    method: 'POST',
    url: `/api/projects/${PROJECT_SLUG}/features`,
    payload: { title: '  Dark mode  ', body: 'Please.' },
  });
  assert.equal(res.statusCode, 201);
  const { feature } = body<{ feature: Feature & { body: string } }>(res);
  assert.equal(feature.title, 'Dark mode');
  assert.equal(feature.status, 'staged');
});

test('POST features rejects a blank title', async () => {
  const res = await ctx.app.inject({
    method: 'POST',
    url: `/api/projects/${PROJECT_SLUG}/features`,
    payload: { title: '   ' },
  });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(body<{ error: string }>(res), { error: 'title_required' });
});

test('POST features 404s for an unknown project', async () => {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/projects/nope/features',
    payload: { title: 'Anything' },
  });
  assert.equal(res.statusCode, 404);
  assert.deepEqual(body<{ error: string }>(res), { error: 'project_not_found' });
});

test('one vote per browser, kept for good: a repeat adds nothing and still answers "voted"', async () => {
  await setVoting(ctx, { proofs: [] });
  const id = await newRequest(ctx, 'Vote once');
  for (let i = 0; i < 3; i++) {
    const res = await castVote(ctx, id, { token: 'browser-A' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(body(res), { voted: true });
  }
  assert.deepEqual((await voteRows(id)).map((r) => r.status), ['counted']);
});

test('the answer never reveals a hold: a vote with no browser token or proof is held, quietly', async () => {
  await setVoting(ctx, { proofs: ['pow'] });
  const id = await newRequest(ctx, 'Quiet holds');
  const res = await castVote(ctx, id, { token: null });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(body(res), { voted: true });
  const [row] = await voteRows(id);
  assert.equal(row.status, 'held');
  assert.deepEqual(row.reasons?.split(','), ['pow_missing', 'no_browser_token']);
});

test('vote 404s for an unknown feature', async () => {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/features/00000000-0000-4000-8000-000000000000/vote',
    payload: { token: 'browser-B' },
  });
  assert.equal(res.statusCode, 404);
  assert.deepEqual(body<{ error: string }>(res), { error: 'feature_not_found' });
});
