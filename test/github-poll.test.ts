import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp, v1, type TestApp } from './helpers';
import { startFakeGitHub, type FakeGitHub } from '../src/dev/fake-github';
import { connectGitHub } from './github-helpers';

// A local server with no tunnel: GitHub can't send webhooks, so Upfund asks GitHub on a timer and
// on "Sync now". And an App made before part 2 (metadata only): Settings says what to update on
// GitHub and where, then what to accept, and sync starts once the account accepts.
let ctx: TestApp;
let gh: FakeGitHub;
let app: { appId: number; installationId: number; slug: string };
const REPO = 'octo-dev/kiln';

before(async () => {
  gh = await startFakeGitHub();
  ctx = await createTestApp({ env: { UPFUND_GITHUB_API: gh.origin, UPFUND_GITHUB_WEB: gh.origin, UPFUND_SECRET: 'test-upfund-secret-0123456789-abcdefghijklmnop' } });
  app = await connectGitHub(ctx, gh, ['kiln'], { permissions: { metadata: 'read' } });
  assert.equal((await v1(ctx, 'POST', '/v1/projects', { slug: 'kiln', name: 'Kiln', repoUrl: `https://github.com/${REPO}` }, ctx.owner)).status, 'done');
});
after(async () => {
  await ctx.close();
  await gh.close();
});

const status = async () => (await v1(ctx, 'GET', '/v1/github')).result;
const state = async () => (await v1(ctx, 'GET', '/v1/projects/kiln/github')).result;
const sync = () => v1(ctx, 'POST', '/v1/github/sync', { project: 'kiln' });
const imported = async () => ((await import('../src/db')).db.prepare("SELECT l.number, f.hidden FROM tracker_links l JOIN features f ON f.id = l.feature_id WHERE l.repo = ? ORDER BY l.number").all(REPO.toLowerCase()) as { number: number; hidden: number }[]);

test('an older App (metadata only): Settings says the App needs its permissions updated, and links the page', async () => {
  const s = await status();
  assert.equal(s.access.ok, false);
  assert.equal(s.access.appNeedsUpdate, true);
  assert.equal(s.access.updateUrl, `${gh.origin}/settings/apps/${app.slug}/permissions`);
  const issues = s.access.list.find((p: { name: string }) => p.name === 'issues');
  assert.deepEqual({ want: issues.want, app: issues.app, ok: issues.ok }, { want: 'write', app: null, ok: false });
  assert.match(issues.why, /labelled upfund/);
  // Sync can be turned on, and says what's missing instead of failing.
  const on = await v1(ctx, 'POST', '/v1/projects/kiln/github', { sync: true }, ctx.owner);
  assert.equal(on.status, 'done', JSON.stringify(on));
  assert.equal(on.result.sync.skipped, 'needs_issues_permission');
  assert.equal((await state()).sync.lastError, 'needs_issues_permission');
  assert.deepEqual(await imported(), []);
});

test('the owner updates the App on GitHub; then the account accepts; then it syncs', async () => {
  gh.updateAppPermissions(app.appId, { metadata: 'read', issues: 'write', pull_requests: 'read', checks: 'write' });
  await sync();
  let s = await status();
  assert.equal(s.access.appNeedsUpdate, false);
  assert.equal(s.access.installationNeedsAccept, true, 'the App has them; the installation hasn’t accepted yet');
  assert.equal(s.access.acceptUrl, `${gh.origin}/settings/installations/${app.installationId}`);
  assert.deepEqual(await imported(), []);
  await gh.acceptPermissions(app.installationId);
  const r = await sync();
  s = await status();
  assert.equal(s.access.ok, true);
  assert.deepEqual(r.result.sync.counts, { imported: 1, imported_held: 1 });
  assert.ok((await state()).sync.lastSyncedAt);
  assert.equal((await state()).sync.lastError, null);
});

test('no webhooks (a local server, no tunnel): a new labelled issue arrives on the next sync, and so does an unlabel', async () => {
  const opened = await gh.act.openIssue(REPO, { title: 'Controller support', body: 'Please.', labels: ['upfund'], user: 'stranger-3' });
  assert.equal(gh.deliveries.length > 0 ? JSON.parse(gh.deliveries.at(-1)!.body).issue?.number : null, opened.number, 'GitHub would have sent it…');
  assert.ok(!(await imported()).some((i) => i.number === opened.number), '…but it had nowhere to go');
  await sync();
  assert.ok((await imported()).some((i) => i.number === opened.number && !i.hidden), 'the poll found it');
  await gh.act.unlabel(REPO, opened.number, 'upfund');
  await sync();
  assert.ok((await imported()).some((i) => i.number === opened.number && i.hidden), 'the poll saw the label come off');
  // The status comments went out through the outbox on the same pass.
  assert.equal(gh.repo(REPO).issues[0].comments.filter((c) => c.performed_via_github_app?.id === app.appId).length, 1);
});

test('voting.githubReactions: separate shows 👍 on its own; counted adds them to votes; hidden hides them', async () => {
  const { db } = await import('../src/db');
  const pid = (db.prepare("SELECT id FROM projects WHERE slug = 'kiln'").get() as { id: string }).id;
  const id = (db.prepare('SELECT feature_id FROM tracker_links WHERE repo = ? AND number = 1').get(REPO.toLowerCase()) as { feature_id: string }).feature_id;
  gh.act.react(REPO, 1, 4);
  await sync();
  const item = async () => JSON.parse((await ctx.app.inject({ method: 'GET', url: `/api/features/${id}` })).body).feature;
  assert.equal((await item()).github_plus_ones, 4, 'separate is the default');
  assert.match((await ctx.app.inject({ method: 'GET', url: `/r/${id}` })).body, /👍 4 on GitHub/);
  const tally = () => v1(ctx, 'POST', '/v1/projects/kiln/tally', {}, ctx.owner);
  db.prepare('UPDATE projects SET voting = ? WHERE id = ?').run(JSON.stringify({ githubReactions: 'counted' }), pid);
  await tally();
  const counted = db.prepare('SELECT vote_count, interest_count FROM features WHERE id = ?').get(id) as { vote_count: number; interest_count: number };
  assert.deepEqual({ ...counted }, { vote_count: 4, interest_count: 4 }, 'no Upfund votes, four 👍');
  assert.equal((await item()).github_plus_ones, undefined, 'counted: not shown twice');
  db.prepare('UPDATE projects SET voting = ? WHERE id = ?').run(JSON.stringify({ githubReactions: 'hidden' }), pid);
  await tally();
  assert.equal((db.prepare('SELECT vote_count FROM features WHERE id = ?').get(id) as { vote_count: number }).vote_count, 0);
  assert.equal((await item()).github_plus_ones, undefined);
  assert.equal((await v1(ctx, 'POST', '/v1/projects/kiln/config/voting', { revision: 0, changes: { githubReactions: 'sometimes' } }, ctx.owner)).status, 'failed');
});

test('an issue that changes while a long list is being read never pushes another past the cursor', async () => {
  const { github } = await import('../src/github/tracker');
  const issues = gh.repo(REPO).issues;
  const at = (s: number) => new Date(Date.UTC(2099, 0, 1, 0, 0, s)).toISOString().replace('.000Z', 'Z');
  const first = issues.length;
  for (let k = 0; k < 250; k++) (await gh.act.openIssue(REPO, { title: `Long list ${k}`, user: 'octo-dev', association: 'OWNER' })).updated_at = at(k);
  const wanted = new Set(issues.slice(first).map((i) => i.number));
  let seen = 0;
  const got: number[] = [];
  for await (const x of github.list(REPO, { label: 'upfund', since: at(0) })) {
    got.push(x.number);
    // As Upfund's own status comments do: early ones change once their page has been read.
    if (++seen <= 5) issues[x.number - 1].updated_at = at(1000 + seen);
  }
  assert.deepEqual([...wanted].filter((n) => !got.includes(n)), [], 'every issue was seen');
  // A whole page changed in one second (a bulk label) still moves on.
  for (const i of issues.slice(first)) i.updated_at = at(5000);
  const bulk = new Set<number>();
  for await (const x of github.list(REPO, { label: 'upfund', since: at(5000) })) bulk.add(x.number);
  assert.equal(bulk.size, 250);
});
