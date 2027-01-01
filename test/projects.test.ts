import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT, approve, createTestApp, PROJECT_SLUG, v1, type TestApp } from './helpers';

// Editing, renaming and archiving a project: the owner's click runs, an agent's waits for one
// click; the slug never changes; archiving is refused while pledges are live and closes the
// public board to anything new without deleting anything.
let ctx: TestApp;
before(async () => {
  ctx = await createTestApp();
});
after(async () => {
  await ctx.close();
});

const url = `/v1/projects/${PROJECT_SLUG}`;
const project = async () => (await import('../src/db')).db.prepare('SELECT name, tagline, repo_url, site_url, archived_at FROM projects WHERE slug = ?').get(PROJECT_SLUG) as Record<string, string | null>;

test('projects.update: the owner renames at once; the agent waits for one click; the slug is not an input', async () => {
  // GitHub can't confirm the repo is public here (no GitHub in this test): it needs the tick (L8).
  const unticked = await v1(ctx, 'POST', url, { name: 'Renamed Project', tagline: 'A tool.', repoUrl: 'https://github.com/example/test-project' }, ctx.owner);
  assert.equal(unticked.error, 'private_repo_needs_confirm');
  const mine = await v1(ctx, 'POST', url, { name: 'Renamed Project', tagline: 'A tool.', repoUrl: 'https://github.com/example/test-project', confirmPrivate: true }, ctx.owner);
  assert.equal(mine.status, 'done', JSON.stringify(mine));
  assert.deepEqual({ ...(await project()), archived_at: undefined }, { name: 'Renamed Project', tagline: 'A tool.', repo_url: 'https://github.com/example/test-project', site_url: null, archived_at: undefined });

  const asked = await v1(ctx, 'POST', url, { name: 'Agent Name', siteUrl: 'https://example.test' });
  assert.equal(asked.statusCode, 202);
  assert.equal(asked.approval!.tier, 'confirm');
  assert.match(asked.approval!.effect, /renames it to "Agent Name".*sets its website link to https:\/\/example\.test.*address \/p\/test-project stays the same/);
  assert.equal((await project()).name, 'Renamed Project', 'nothing changes before the click');
  assert.equal((await approve(ctx, asked.approval!.id)).status, 'done');
  assert.equal((await project()).name, 'Agent Name');

  const slug = await v1(ctx, 'POST', url, { slug: 'new-slug' }, ctx.owner);
  assert.equal(slug.statusCode, 400, 'the slug is the public link: not editable');
  assert.equal(slug.error, 'invalid_input');
});

test('projects.update: null removes a link, text is cleaned, bad links and empty edits are refused', async () => {
  assert.equal((await v1(ctx, 'POST', url, { siteUrl: null }, ctx.owner)).status, 'done');
  assert.equal((await project()).site_url, null);
  assert.equal((await v1(ctx, 'POST', url, { repoUrl: 'javascript:alert(1)' }, ctx.owner)).error, 'invalid_input');
  assert.equal((await v1(ctx, 'POST', url, { repoUrl: 'https://github.com/example/test-project' }, ctx.owner)).error, 'nothing_to_update');
  const hostile = await v1(ctx, 'POST', url, { tagline: 'Fast‮ txt.exe <b>bold</b>​ CLI' }, ctx.owner);
  assert.equal(hostile.status, 'done');
  assert.doesNotMatch(String((await project()).tagline), /[‮​<>]/, 'hidden characters and markup are dropped');
  assert.equal((await v1(ctx, 'POST', url, { name: '​ ​' }, ctx.owner)).error, 'name_required');
  assert.equal((await v1(ctx, 'POST', url, { tagline: 'x'.repeat(201) }, ctx.owner)).error, 'tagline_too_long');
  assert.equal((await v1(ctx, 'POST', '/v1/projects/nope', { name: 'X' }, ctx.owner)).statusCode, 404);
});

test('projects.archive: refused while a pledge is live; then off the roster, board closed, restore reopens', async () => {
  const { db, uid } = await import('../src/db');
  const featureId = ctx.featureId;
  const pledge = uid();
  db.prepare("INSERT INTO pledges (id, feature_id, amount_cents, status, rail, consent_text, deadline_at) VALUES (?, ?, 500, 'active', 'stripe', 'x', '2099-01-01T00:00:00Z')").run(pledge, featureId);
  const refused = await v1(ctx, 'POST', `${url}/archive`, {}, ctx.owner);
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.error, 'live_pledges_first');
  const agentAsk = await v1(ctx, 'POST', `${url}/archive`, {});
  assert.equal(agentAsk.statusCode, 409, 'refused at once, not parked for a click that can only fail');
  db.prepare("UPDATE pledges SET status = 'released' WHERE id = ?").run(pledge);

  // The agent asks; a pledge arriving before the click still stops it.
  const asked = await v1(ctx, 'POST', `${url}/archive`, {});
  assert.equal(asked.statusCode, 202);
  db.prepare("UPDATE pledges SET status = 'active' WHERE id = ?").run(pledge);
  const late = await approve(ctx, asked.approval!.id);
  assert.equal(late.status, 'failed');
  assert.equal((late.result as { error: string }).error, 'live_pledges_first');
  db.prepare("UPDATE pledges SET status = 'released' WHERE id = ?").run(pledge);

  const done = await v1(ctx, 'POST', `${url}/archive`, {}, ctx.owner);
  assert.equal(done.status, 'done');
  assert.ok(done.result.project.archived_at);
  assert.equal((await v1(ctx, 'POST', `${url}/archive`, {}, ctx.owner)).error, 'already_archived');

  const roster = await v1(ctx, 'GET', '/v1/projects', undefined, {});
  assert.ok(!roster.result.projects.some((p: { slug: string }) => p.slug === PROJECT_SLUG), 'off the public roster');
  const all = await v1(ctx, 'GET', '/v1/projects?includeArchived=true', undefined, {});
  assert.ok(all.result.projects.find((p: { slug: string; archived_at: string }) => p.slug === PROJECT_SLUG).archived_at, '"show archived" lists it');

  const page = await ctx.app.inject({ method: 'GET', url: `/p/${PROJECT_SLUG}` });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /class="upf-note upf-archived"/);
  assert.doesNotMatch(page.body, /id="suggest"/, 'no request form');
  const submit = await ctx.app.inject({ method: 'POST', url: `/api/projects/${PROJECT_SLUG}/features`, payload: { title: 'A new idea' } });
  assert.equal(submit.statusCode, 409);
  assert.equal(JSON.parse(submit.body).error, 'project_archived');
  const vote = await ctx.app.inject({ method: 'POST', url: `/api/features/${featureId}/vote`, payload: { token: 'b1', proofs: {} } });
  assert.equal(JSON.parse(vote.body).error, 'project_archived');
  const pledgeStart = await ctx.app.inject({ method: 'POST', url: `/api/features/${featureId}/pledge`, payload: { amount_cents: 500 } });
  assert.equal(pledgeStart.statusCode, 409);
  assert.equal(JSON.parse(pledgeStart.body).error, 'project_archived');

  assert.equal((await v1(ctx, 'POST', `${url}/restore`, {}, AGENT)).statusCode, 202, "an agent's restore waits for a click");
  const restored = await v1(ctx, 'POST', `${url}/restore`, {}, ctx.owner);
  assert.equal(restored.status, 'done');
  assert.equal((await project()).archived_at, null);
  assert.doesNotMatch((await ctx.app.inject({ method: 'GET', url: `/p/${PROJECT_SLUG}` })).body, /upf-archived/);
  assert.equal((await v1(ctx, 'POST', `${url}/restore`, {}, ctx.owner)).error, 'not_archived');
});
