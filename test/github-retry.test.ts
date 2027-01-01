import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp, v1, type TestApp } from './helpers';
import { startFakeGitHub, type FakeGitHub } from '../src/dev/fake-github';
import { connectGitHub, deliverInto } from './github-helpers';

// GitHub never redelivers a webhook Upfund couldn't apply. So a failed delivery (or sync) schedules
// a targeted re-sync of that repo after 1, 5, then 15 minutes, then stops and says so; a burst of
// failures is one re-sync, never a storm; a success starts the backoff over. With webhooks on, a
// safety-net pass reads the repo every 15 minutes by default (hourly or never, per project). Both
// are per-project settings, and each change of state is one line in the activity timeline.
let ctx: TestApp | undefined;
let gh: FakeGitHub;
const REPO = 'octo-dev/kiln';
const MIN = 60_000;

before(async () => {
  gh = await startFakeGitHub({ deliver: deliverInto(() => ctx) });
  ctx = await createTestApp({ env: { UPFUND_GITHUB_API: gh.origin, UPFUND_GITHUB_WEB: gh.origin, UPFUND_SECRET: 'test-upfund-secret-0123456789-abcdefghijklmnop', UPFUND_WEBHOOK_URL: 'https://hooks.example.test' } });
  await connectGitHub(ctx, gh, ['kiln']);
  assert.equal((await v1(ctx, 'POST', '/v1/projects', { slug: 'kiln', name: 'Kiln', repoUrl: `https://github.com/${REPO}` }, ctx.owner)).status, 'done');
  const on = await v1(ctx, 'POST', '/v1/projects/kiln/github', { sync: true }, ctx.owner);
  assert.equal(on.status, 'done', JSON.stringify(on));
});
after(async () => {
  gh.outage(0);
  await ctx?.close();
  await gh.close();
});

const c = () => ctx!;
const sync = async () => import('../src/github/sync');
const retry = async () => (await v1(c(), 'GET', '/v1/projects/kiln/github')).result.sync.retry;
const timeline = async () => ((await v1(c(), 'GET', '/v1/activity?project=kiln&limit=500')).result.activity as { op: string; outcome: string; error: string | null }[]).filter((a) => a.op === 'github.retry');
const outcomes = async () => (await timeline()).map((a) => a.outcome).reverse();
/** Every read of the repo's issues (a sync pass), as the fake saw them. */
const passes = () => gh.requests.filter((r) => r.method === 'GET' && /^\/repos\/octo-dev\/kiln\/issues\?/.test(r.path)).length;
const configure = (patch: object) => v1(c(), 'POST', '/v1/projects/kiln/github', patch, c().owner);
let t0 = 0;
const at = (minutes: number) => new Date(t0 + minutes * MIN);
const same = (iso: string | null, d: Date) => iso !== null && Date.parse(iso) === d.getTime();

test('defaults: automatic retries on, the safety net every 15 minutes, and a healthy repo', async () => {
  const s = (await v1(c(), 'GET', '/v1/projects/kiln/github')).result.sync;
  assert.equal(s.settings.autoRetry, true);
  assert.equal(s.settings.safetyNet, '15m');
  assert.deepEqual([s.retry.state, s.retry.failures, s.retry.nextAt, s.retry.message], ['healthy', 0, null, null]);
});

test('a burst of failed deliveries schedules ONE re-sync of that repo, a minute out; no retry storm', async () => {
  gh.outage(10_000);
  const before = passes();
  const started = Date.now();
  // Five pull requests arrive while GitHub's API is failing: each delivery's triage fails.
  for (let i = 0; i < 5; i++) await gh.act.openIssue(REPO, { title: `Change ${i}`, body: 'Fixes #1', user: 'contrib', association: 'CONTRIBUTOR', pull: { files: ['src/a.rs'] } });
  const r = await retry();
  assert.equal(r.state, 'retrying');
  assert.equal(r.failures, 5);
  assert.equal(r.attempt, 1);
  assert.equal(r.error, 'github_error');
  assert.match(r.message, /GitHub answered with an error/);
  const due = Date.parse(r.nextAt);
  assert.ok(due >= started + MIN - 2000 && due <= Date.now() + MIN + 2000, 'a minute after the first failure');
  assert.equal(passes(), before, 'no sync pass was started by the deliveries themselves');
  assert.deepEqual(await outcomes(), ['retrying'], 'one line in the timeline, not five');
  t0 = due - MIN;
  // The 20-second timer before the retry is due: nothing runs (the safety net waits for the retry).
  const { syncDue } = await sync();
  const early = await syncDue({ now: at(0.5), webhooks: true });
  assert.deepEqual(early!.projects, []);
  assert.equal(passes(), before);
});

test('the re-syncs follow 1, 5, 15 minutes, then it stops and says so, once', async () => {
  const { syncDue } = await sync();
  const r1 = await syncDue({ now: at(1), webhooks: true });
  assert.equal(r1!.projects.length, 1);
  assert.equal(r1!.projects[0].retry, true);
  let r = await retry();
  assert.deepEqual([r.state, r.attempt, same(r.nextAt, at(6))], ['retrying', 2, true]);
  assert.deepEqual((await syncDue({ now: at(5.9), webhooks: true }))!.projects, [], 'not before the 5 minutes');
  await syncDue({ now: at(6), webhooks: true });
  r = await retry();
  assert.deepEqual([r.state, r.attempt, same(r.nextAt, at(21))], ['retrying', 3, true]);
  await syncDue({ now: at(21), webhooks: true });
  r = await retry();
  assert.deepEqual([r.state, r.nextAt], ['failed', null]);
  assert.equal(r.failures, 8, 'five deliveries and three re-syncs');
  // After giving up, the safety net still reads the repo every 15 minutes; failing again adds no line.
  const n = passes();
  await syncDue({ now: at(21 + 15), webhooks: true });
  assert.equal(passes(), n + 1);
  assert.equal((await retry()).state, 'failed');
  assert.deepEqual(await outcomes(), ['retrying', 'gave_up']);
});

test('a success clears it and starts the backoff over: the next failure waits a minute again', async () => {
  gh.outage(0);
  const { syncDue, noteFailure } = await sync();
  await syncDue({ now: at(21 + 30), webhooks: true });
  const r = await retry();
  assert.deepEqual([r.state, r.failures, r.attempt, r.error, r.message], ['healthy', 0, 0, null, null]);
  assert.deepEqual(await outcomes(), ['retrying', 'gave_up', 'recovered']);
  const { db } = await import('../src/db');
  const pid = (db.prepare("SELECT id FROM projects WHERE slug = 'kiln'").get() as { id: string }).id;
  noteFailure(pid, 'github_unreachable', { now: at(60) });
  const again = await retry();
  assert.deepEqual([again.state, again.attempt, same(again.nextAt, at(61))], ['retrying', 1, true]);
  assert.match(again.message, /did not answer in time/);
  await syncDue({ now: at(61), webhooks: true }); // GitHub is fine: the retry succeeds
  assert.equal((await retry()).state, 'healthy');
  assert.deepEqual(await outcomes(), ['retrying', 'gave_up', 'recovered', 'retrying', 'recovered']);
});

test('automatic retries off: a failure shows at once, nothing is scheduled; on again resumes', async () => {
  const off = await configure({ autoRetry: false });
  assert.equal(off.status, 'done', JSON.stringify(off));
  assert.equal(off.result.settings.autoRetry, false);
  gh.outage(10_000);
  await gh.act.openIssue(REPO, { title: 'One more', body: 'Fixes #1', user: 'contrib', association: 'CONTRIBUTOR', pull: { files: ['src/b.rs'] } });
  let r = await retry();
  assert.deepEqual([r.state, r.nextAt, r.failures], ['failed', null, 1]);
  const { syncDue } = await sync();
  const n = passes();
  assert.deepEqual((await syncDue({ now: at(120), webhooks: true }))!.projects.filter((p) => p.retry), [], 'no re-sync is ever due');
  assert.deepEqual((await outcomes()).slice(-1), ['not_retried']);
  gh.outage(0);
  // Sync now (the maintainer's button) clears it.
  const now = await v1(c(), 'POST', '/v1/github/sync', { project: 'kiln' }, c().owner);
  assert.equal(now.status, 'done');
  r = await retry();
  assert.equal(r.state, 'healthy');
  assert.ok(passes() > n);
  assert.equal((await configure({ autoRetry: true })).result.settings.autoRetry, true);
});

test('turning retries off while one is scheduled stops it', async () => {
  const { noteFailure } = await sync();
  gh.outage(10_000, '/pulls'); // the repo reads, but PR triage keeps failing: the pass after the change fails too
  const { db } = await import('../src/db');
  const pid = (db.prepare("SELECT id FROM projects WHERE slug = 'kiln'").get() as { id: string }).id;
  noteFailure(pid, 'github_error');
  assert.equal((await retry()).state, 'retrying');
  await configure({ autoRetry: false });
  const r = await retry();
  assert.deepEqual([r.state, r.nextAt], ['failed', null]);
  await configure({ autoRetry: true });
  gh.outage(0);
  assert.equal((await v1(c(), 'POST', '/v1/github/sync', { project: 'kiln' }, c().owner)).status, 'done');
  assert.equal((await retry()).state, 'healthy');
});

test('the safety net: 15 minutes by default, hourly, or off while webhooks work; 5 minutes without webhooks', async () => {
  const { syncDue } = await sync();
  const { db } = await import('../src/db');
  const last = () => (db.prepare("SELECT r.last_synced_at AS t FROM tracker_repos r JOIN projects p ON p.id = r.project_id WHERE p.slug = 'kiln'").get() as { t: string }).t;
  const base = Date.parse(last());
  const when = (m: number) => new Date(base + m * MIN);
  const ran = async (m: number, webhooks = true) => (await syncDue({ now: when(m), webhooks }))!.projects.length === 1;
  assert.equal(await ran(14), false);
  assert.equal(await ran(15), true, '15 minutes by default');
  assert.equal((await configure({ safetyNet: '1h' })).result.settings.safetyNet, '1h');
  const b3 = Date.parse(last()); // configure runs a pass, on the real clock
  const at3 = (m: number, webhooks = true) => syncDue({ now: new Date(b3 + m * MIN), webhooks }).then((r) => r!.projects.length === 1);
  assert.equal(await at3(30), false);
  assert.equal(await at3(5, false), true, 'no webhooks: every 5 minutes whatever the setting');
  const b4 = Date.parse(last());
  assert.equal(await syncDue({ now: new Date(b4 + 59 * MIN), webhooks: true }).then((r) => r!.projects.length), 0);
  assert.equal(await syncDue({ now: new Date(b4 + 60 * MIN), webhooks: true }).then((r) => r!.projects.length), 1, 'hourly');
  await configure({ safetyNet: 'off' });
  const b5 = Date.parse(last());
  assert.equal(await syncDue({ now: new Date(b5 + 24 * 60 * MIN), webhooks: true }).then((r) => r!.projects.length), 0, 'off: webhooks only');
  assert.equal(await syncDue({ now: new Date(b5 + 5 * MIN), webhooks: false }).then((r) => r!.projects.length), 1, 'still polls when GitHub can’t reach the server');
  const bad = await configure({ safetyNet: '5m' });
  assert.equal(bad.status, 'failed');
  await configure({ safetyNet: '15m' });
});

test('an agent may change them only through the maintainer’s confirm, like the other sync settings', async () => {
  const asked = await v1(c(), 'POST', '/v1/projects/kiln/github', { autoRetry: false, safetyNet: '1h' });
  assert.equal(asked.statusCode, 202);
  assert.equal(asked.approval!.tier, 'confirm');
  assert.match(asked.approval!.effect, /turns off automatic retries after a failed delivery; sets the safety-net check to every hour/);
});
