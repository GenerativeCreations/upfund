import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { body, createTestApp, ORIGIN, PROJECT_SLUG, pricedItem, roadmapItem, v1, type TestApp } from './helpers';

// The descriptor an agent finds a board by: one schema for the server that builds it and the CLI
// that accepts it, public and cache-friendly, every address on the deployment's own origin.
let ctx: TestApp;
before(async () => {
  ctx = await createTestApp();
});
after(async () => {
  await ctx.close();
});

const get = (url: string) => ctx.app.inject({ method: 'GET', url });

test('the board descriptor validates against the schema, with public cache headers', async () => {
  const { validateDescriptor } = await import('../src/agents/descriptor');
  const res = await get(`/p/${PROJECT_SLUG}/upfund.json`);
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['content-type']), /^application\/json/);
  assert.equal(res.headers['cache-control'], 'public, max-age=300');
  assert.equal(res.headers['access-control-allow-origin'], '*');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  const d = validateDescriptor(body(res), `${ORIGIN}/p/${PROJECT_SLUG}/upfund.json`);
  assert.equal(d.kind, 'board');
  if (d.kind !== 'board') return;
  assert.equal(d.upfund, 1, 'a schema version');
  assert.equal(d.board.url, `${ORIGIN}/p/${PROJECT_SLUG}`);
  assert.equal(d.funding.charged, 'on_ship');
  assert.deepEqual(d.proofs, [{ kind: 'altcha-pow', algorithm: 'SHA-256', max_number: d.proofs[0].max_number }]);
  assert.equal(d.agents.votes_count_toward_threshold, false, 'off by default');
  assert.ok(d.agents.never.includes('pay'));
  for (const e of Object.values(d.endpoints)) assert.ok(e.url.startsWith(ORIGIN + '/'), e.url);
  assert.equal(d.endpoints.vote.url, `${ORIGIN}/v1/items/{id}/vote`);

  assert.equal((await get('/p/no-such-board/upfund.json')).statusCode, 404);
});

test('the deployment descriptor lists the boards; the descriptor never takes its origin from the Host header', async () => {
  const { validateDescriptor } = await import('../src/agents/descriptor');
  const res = await ctx.app.inject({ method: 'GET', url: '/.well-known/upfund.json', headers: { host: 'evil.example' } });
  const d = validateDescriptor(body(res), `${ORIGIN}/.well-known/upfund.json`);
  assert.equal(d.kind, 'deployment');
  if (d.kind !== 'deployment') return;
  assert.equal(d.origin, ORIGIN);
  assert.deepEqual(d.boards.map((b) => b.slug), [PROJECT_SLUG]);
});

test('validation refuses a descriptor from another origin, or one pointing off its own', async () => {
  const { validateDescriptor } = await import('../src/agents/descriptor');
  const good = body<Record<string, any>>(await get(`/p/${PROJECT_SLUG}/upfund.json`));
  assert.throws(() => validateDescriptor(good, 'https://lookalike.example/p/x/upfund.json'), /came from/);
  const offsite = structuredClone(good);
  offsite.endpoints.pledge_link.url = 'https://phish.example/r/{id}/pledge';
  assert.throws(() => validateDescriptor(offsite, ORIGIN + '/'), /off its own origin/);
  const odd = structuredClone(good);
  odd.endpoints.vote.method = 'DELETE';
  assert.throws(() => validateDescriptor(odd, ORIGIN + '/'), /not an Upfund descriptor/);
  assert.throws(() => validateDescriptor({ hello: 'world' }, ORIGIN + '/'), /not an Upfund descriptor/);
  assert.throws(() => validateDescriptor({ ...good, upfund: 2 }, ORIGIN + '/'), /not an Upfund descriptor/);
});

test('board.roadmap: the open roadmap in the maintainer’s words only, never a community request', async () => {
  const planned = await roadmapItem(ctx, 'Planned: plugin API');
  const priced = await pricedItem(ctx, 'Priced: offline mode', 120);
  const r = await v1(ctx, 'GET', `/v1/projects/${PROJECT_SLUG}/roadmap`, undefined, {});
  assert.equal(r.status, 'done');
  const ids = r.result.items.map((i: { id: string }) => i.id);
  assert.ok(ids.includes(planned) && ids.includes(priced));
  assert.ok(!ids.includes(ctx.featureId), 'the staged community request is not on it');
  const p = r.result.items.find((i: { id: string }) => i.id === priced);
  assert.equal(p.pledges_open, true);
  assert.equal(p.title, 'Priced: offline mode');
  assert.equal(p.url, `${ORIGIN}/r/${priced}`);
});

test('the README checklist snippets carry a FUNDING.yml line and a package.json line', async () => {
  const s = body<{ fundingYml: string; packageJson: string }>(await get(`/embed/snippet/${PROJECT_SLUG}`));
  assert.equal(s.fundingYml, `custom: ["${ORIGIN}/p/${PROJECT_SLUG}"]`);
  assert.deepEqual(JSON.parse(`{${s.packageJson}}`), { funding: { type: 'upfund', url: `${ORIGIN}/p/${PROJECT_SLUG}` } });
});
