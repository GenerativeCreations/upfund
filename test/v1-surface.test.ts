import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { body, createTestApp, PROJECT_SLUG, type TestApp } from './helpers';

// Default v1 configuration: every pre-v1 extra is hidden, moderation and field limits work.
let ctx: TestApp;
before(async () => {
  ctx = await createTestApp();
});
after(async () => {
  await ctx.close();
});

const auth = () => ({ authorization: `Bearer ${ctx.apiKey}` });

test('health reports the service with no rails configured', async () => {
  const b = body<{ ok: boolean; service: string; pledges: { enabled: boolean } }>(await ctx.app.inject({ method: 'GET', url: '/api/health' }));
  assert.deepEqual([b.ok, b.service, b.pledges.enabled], [true, 'upfund', false]);
});

test('removed surfaces are gone: donations, alerts, webhooks, the legacy widget', async () => {
  const probes: [string, string][] = [
    ['POST', `/api/features/${ctx.featureId}/donate`],
    ['POST', '/api/donations/x/confirm'],
    ['GET', '/api/alerts'],
    ['POST', `/api/projects/${PROJECT_SLUG}/webhooks`],
    ['GET', '/api/payment-providers'],
    ['GET', '/widget.js'],
    ['GET', '/donate/success'],
  ];
  for (const [method, url] of probes) {
    const res = await ctx.app.inject({ method: method as 'GET' | 'POST', url, headers: auth(), payload: method === 'POST' ? {} : undefined });
    assert.equal(res.statusCode, 404, `${method} ${url} should not be mounted`);
  }
});

test('projects: the roster, one board, and a 404 for an unknown slug', async () => {
  const { projects } = body<{ projects: { slug: string; features_count: number }[] }>(await ctx.app.inject({ method: 'GET', url: '/api/projects' }));
  assert.deepEqual(projects.map((p) => [p.slug, p.features_count]), [[PROJECT_SLUG, 1]]);
  const one = body<{ features: { id: string; pledged_cents: number }[] }>(await ctx.app.inject({ method: 'GET', url: `/api/projects/${PROJECT_SLUG}` }));
  assert.deepEqual(one.features.map((f) => [f.id, f.pledged_cents]), [[ctx.featureId, 0]]);
  assert.equal((await ctx.app.inject({ method: 'GET', url: '/api/projects/nope' })).statusCode, 404);
});

test('the maintainer surface: a wrong or missing token is refused; a new board is the owner\'s, with a slug and a name', async () => {
  assert.equal((await ctx.app.inject({ method: 'GET', url: `/v1/projects/${PROJECT_SLUG}/items` })).statusCode, 401);
  assert.equal((await ctx.app.inject({ method: 'GET', url: `/v1/projects/${PROJECT_SLUG}/items`, headers: { authorization: 'Bearer wrong' } })).statusCode, 401);
  // A new board is public text under the owner's name: the agent's token may only propose one.
  const asked = await ctx.app.inject({ method: 'POST', url: '/v1/projects', headers: auth(), payload: { slug: 'agent-board', name: 'x' } });
  assert.equal(asked.statusCode, 202);
  assert.equal(JSON.parse(asked.body).approval.tier, 'confirm');
  assert.equal((await ctx.app.inject({ method: 'GET', url: '/p/agent-board' })).statusCode, 404, 'nothing exists until the maintainer confirms');
  const post = (payload: object) => ctx.app.inject({ method: 'POST', url: '/v1/projects', headers: ctx.owner, payload });
  assert.equal((await post({ slug: 'Bad Slug', name: 'x' })).statusCode, 400);
  assert.equal((await post({ slug: 'new-board', name: 'New board' })).statusCode, 200);
  assert.equal((await post({ slug: 'new-board', name: 'Again' })).statusCode, 409);
});

test('field limits: title and body', async () => {
  const post = (payload: object) =>
    ctx.app.inject({ method: 'POST', url: `/api/projects/${PROJECT_SLUG}/features`, payload });
  assert.equal((await post({ title: 'x'.repeat(141) })).statusCode, 400);
  assert.equal((await post({ title: 'ok', body: 'x'.repeat(4001) })).statusCode, 400);
  const ok = await post({ title: '  Fits  ', body: 'x'.repeat(4000) });
  assert.equal(ok.statusCode, 201);
  assert.equal(body<{ feature: { title: string } }>(ok).feature.title, 'Fits');
});

test('moderation: a hidden request leaves the public board and cannot be voted on', async () => {
  const created = await ctx.app.inject({
    method: 'POST',
    url: `/api/projects/${PROJECT_SLUG}/features`,
    payload: { title: 'Spam spam spam' },
  });
  const id = body<{ feature: { id: string } }>(created).feature.id;

  const noKey = await ctx.app.inject({ method: 'POST', url: `/v1/items/${id}/hide` });
  assert.equal(noKey.statusCode, 401);

  const hide = await ctx.app.inject({ method: 'POST', url: `/v1/items/${id}/hide`, headers: auth() });
  assert.equal(hide.statusCode, 200);

  const board = body<{ features: { id: string }[] }>(
    await ctx.app.inject({ method: 'GET', url: `/api/projects/${PROJECT_SLUG}` }),
  );
  assert.ok(!board.features.some((f) => f.id === id));
  const vote = await ctx.app.inject({ method: 'POST', url: `/api/features/${id}/vote`, payload: { token: 'a' } });
  assert.equal(vote.statusCode, 404);

  const unhide = await ctx.app.inject({ method: 'POST', url: `/v1/items/${id}/unhide`, headers: auth() });
  assert.equal(body<{ result: { hidden: boolean } }>(unhide).result.hidden, false);
});

test('hosted pages are served: board, pledge return pages, maintainer page, stylesheet', async () => {
  for (const [url, type] of [
    [`/p/${PROJECT_SLUG}`, 'text/html'],
    ['/pledge/done?pledge=x', 'text/html'],
    ['/pledge/cancel', 'text/html'],
    ['/pledge/manage?pledge=x&t=y', 'text/html'],
    ['/admin', 'text/html'],
    ['/upfund.css', 'text/css'],
  ]) {
    const res = await ctx.app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 200, url);
    assert.match(String(res.headers['content-type']), new RegExp(type), url);
  }
  const terms = await ctx.app.inject({ method: 'GET', url: '/api/funding-terms' });
  assert.match(body<{ how_funding_works: string }>(terms).how_funding_works, /never charged/);
});

test('no rail configured: pledges report disabled and a pledge is refused', async () => {
  const h = body<{ pledges: { enabled: boolean } }>(await ctx.app.inject({ method: 'GET', url: '/api/health' }));
  assert.equal(h.pledges.enabled, false);
  const res = await ctx.app.inject({ method: 'POST', url: `/api/features/${ctx.featureId}/pledge`, payload: { amount_cents: 500 } });
  assert.equal(res.statusCode, 503);
});

test('a public write through /v1 counts once against the rate limit, like the same write through /api', async () => {
  let n = 0;
  const left = async (url: string) => {
    const res = await ctx.app.inject({ method: 'POST', url, payload: { title: `Similar ${++n}` }, remoteAddress: '10.44.0.1' });
    assert.equal(res.statusCode, 200, res.body);
    return Number(res.headers['x-ratelimit-remaining']);
  };
  const start = await left(`/api/projects/${PROJECT_SLUG}/similar`);
  const after = [await left(`/v1/projects/${PROJECT_SLUG}/similar`), await left(`/v1/projects/${PROJECT_SLUG}/similar`), await left(`/api/projects/${PROJECT_SLUG}/similar`)];
  assert.deepEqual(after, [start - 1, start - 2, start - 3]);
});
