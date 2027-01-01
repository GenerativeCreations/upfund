import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { approve, createTestApp, v1, type TestApp } from './helpers';
import { startFakeGitHub, type FakeGitHub } from '../src/dev/fake-github';
import { connectGitHub, deliverInto } from './github-helpers';

// A closed issue proposes; it never moves money. Security M1: GitHub lets an issue's author close
// their own issue, so only someone with write access to the repo (asked of the collaborators API,
// after re-fetching the issue) can close an issue into a proposal.
let ctx: TestApp | undefined;
let gh: FakeGitHub;
const REPO = 'octo-dev/kiln';

before(async () => {
  gh = await startFakeGitHub({ deliver: deliverInto(() => ctx) });
  ctx = await createTestApp({ env: { UPFUND_GITHUB_API: gh.origin, UPFUND_GITHUB_WEB: gh.origin, UPFUND_SECRET: 'test-upfund-secret-0123456789-abcdefghijklmnop', UPFUND_WEBHOOK_URL: 'https://hooks.example.test' } });
  await connectGitHub(ctx, gh, ['kiln']);
  assert.equal((await v1(ctx, 'POST', '/v1/projects', { slug: 'kiln', name: 'Kiln', repoUrl: `https://github.com/${REPO}` }, ctx.owner)).status, 'done');
  assert.equal((await v1(ctx, 'POST', '/v1/projects/kiln/github', { sync: true }, ctx.owner)).status, 'done');
});
after(async () => {
  await ctx?.close();
  await gh.close();
});
const c = () => ctx!;
const db = async () => (await import('../src/db')).db;
const itemOf = async (n: number) => ((await db()).prepare('SELECT f.* FROM tracker_links l JOIN features f ON f.id = l.feature_id WHERE l.repo = ? AND l.number = ?').get(REPO, n) as Record<string, any>);
const open = async () => (await v1(c(), 'GET', '/v1/projects/kiln/github/proposals')).result.proposals as { id: string; kind: string; reason: string; actor: string; actor_permission: string; feature_id: string; details: any }[];
const pendingApprovals = async () => Number(((await db()).prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get() as { n: number }).n);

test('the setup: issue #1 (a stranger’s) adopted and priced, so closing it could mean money', async () => {
  const id = (await itemOf(1)).id;
  assert.equal((await v1(c(), 'POST', `/v1/items/${id}/promote`, { title: 'Map editor', summary: 'An in-game map editor.' }, c().owner)).status, 'done');
  const asked = await v1(c(), 'POST', `/v1/items/${id}/accept`, { goalUsd: 300 });
  assert.equal((await approve(c(), asked.approval!.id)).status, 'done');
  assert.equal((await itemOf(1)).status, 'accepted');
});

test('M1: closed as completed by its own author (no write access) proposes nothing, and says so', async () => {
  const approvals = await pendingApprovals();
  await gh.act.close(REPO, 1, 'completed', 'stranger-1');
  const list = await open();
  assert.equal(list.filter((p) => p.kind !== 'note').length, 0, 'no ship proposal');
  const note = list.find((p) => p.kind === 'note')!;
  assert.deepEqual([note.reason, note.actor, note.actor_permission], ['closed_by_author', 'stranger-1', 'read']);
  assert.equal(await pendingApprovals(), approvals, 'nothing waits for a passkey');
  assert.equal((await itemOf(1)).status, 'accepted', 'money untouched');
  assert.ok(gh.requests.some((r) => r.path === `/repos/${REPO}/issues/1` && r.method === 'GET'), 're-fetched before deciding');
  assert.ok(gh.requests.some((r) => r.path === `/repos/${REPO}/collaborators/stranger-1/permission`), 'asked GitHub for the closer’s permission');
});

test('M1: the Triage role is not write access either', async () => {
  await gh.act.reopen(REPO, 1, 'octo-dev');
  await gh.act.close(REPO, 1, 'completed', 'triager');
  assert.equal((await open()).filter((p) => p.kind === 'ship').length, 0);
  assert.ok((await open()).some((p) => p.reason === 'closed_by_non_collaborator' && p.actor_permission === 'read'));
});

test('closed as completed by a collaborator with write access proposes ship: a proposal, still needing the passkey and a link', async () => {
  await gh.act.reopen(REPO, 1, 'octo-dev');
  const approvals = await pendingApprovals();
  await gh.act.close(REPO, 1, 'completed', 'helper');
  const ship = (await open()).find((p) => p.kind === 'ship')!;
  assert.ok(ship);
  assert.equal(ship.actor_permission, 'write');
  assert.equal(await pendingApprovals(), approvals, 'a suggestion only: nothing is queued, nothing charged');
  assert.equal((await itemOf(1)).status, 'accepted');
  // Acting on it is the ordinary ship: it parks for the passkey and needs a public link.
  const asked = await v1(c(), 'POST', `/v1/items/${ship.feature_id}/ship`, { url: 'https://github.com/octo-dev/kiln/releases/tag/v2' });
  assert.equal(asked.approval!.tier, 'passkey');
  // A second close event (a poll after the webhook) adds nothing; a reopen withdraws it.
  await v1(c(), 'POST', '/v1/github/sync', { project: 'kiln' });
  assert.equal((await open()).filter((p) => p.kind === 'ship').length, 1);
  await gh.act.reopen(REPO, 1, 'octo-dev');
  assert.equal((await open()).filter((p) => p.kind === 'ship').length, 0, 'reopened: superseded');
});

test('not planned proposes hide for a community request; duplicate proposes merge with a suggested target', async () => {
  const a = await gh.act.openIssue(REPO, { title: 'Totally unrelated wish', body: 'Hats for ships.', labels: ['upfund'], user: 'stranger-4' });
  await gh.act.close(REPO, a.number, 'not_planned', 'octo-dev');
  assert.ok((await open()).some((p) => p.kind === 'hide' && p.details.issue === a.number));
  const dup = await gh.act.openIssue(REPO, { title: 'Map editor for levels', body: 'An in-game map editor please.', labels: ['upfund'], user: 'stranger-5' });
  await gh.act.close(REPO, dup.number, 'duplicate', 'helper');
  const merge = (await open()).find((p) => p.kind === 'merge')!;
  assert.ok(merge, JSON.stringify(await open()));
  assert.equal(merge.details.suggestInto, (await itemOf(1)).id, 'the duplicates module’s best match');
  const dismissed = await v1(c(), 'POST', `/v1/github/proposals/${merge.id}/dismiss`, {});
  assert.equal(dismissed.result.dismissed, true);
});

test('a stale close event (the issue is open again on GitHub) proposes nothing', async () => {
  const x = await gh.act.openIssue(REPO, { title: 'Stale one', body: 'x', labels: ['upfund'], user: 'stranger-6' });
  const before = (await open()).length;
  const payload = { action: 'closed', issue: { id: 1, number: x.number, title: 'Stale one', state: 'closed', state_reason: 'completed', labels: [{ name: 'upfund' }], user: { login: 'stranger-6', type: 'User' } }, repository: { full_name: REPO }, sender: { login: 'helper', type: 'User' }, installation: { id: [...gh.installations.values()][0].id } };
  const h = gh.webhook([...gh.apps.keys()][0], 'issues', payload);
  const res = await c().app.inject({ method: 'POST', url: '/api/webhooks/github', headers: h.headers, payload: h.body });
  assert.equal(JSON.parse(res.body).result, 'closed');
  assert.equal((await open()).length, before, 're-fetched: GitHub says it is open');
});
