import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp, v1, type TestApp } from './helpers';
import { startFakeGitHub, type FakeGitHub } from '../src/dev/fake-github';
import { connectGitHub, writtenByApp } from './github-helpers';

// Pull request triage (§1e; M9, M10): one check run per head commit that always concludes neutral,
// at most one label, and nothing ever closed, merged or blocked. Its words are the vetted
// builder's: numbers, fixed phrases, adopted titles; never a contributor's or requester's words.
let ctx: TestApp;
let gh: FakeGitHub;
let appId: number;
const REPO = 'octo-dev/kiln';

before(async () => {
  gh = await startFakeGitHub();
  ctx = await createTestApp({ env: { UPFUND_GITHUB_API: gh.origin, UPFUND_GITHUB_WEB: gh.origin, UPFUND_SECRET: 'test-upfund-secret-0123456789-abcdefghijklmnop' } });
  appId = (await connectGitHub(ctx, gh, ['kiln'])).appId;
  assert.equal((await v1(ctx, 'POST', '/v1/projects', { slug: 'kiln', name: 'Kiln', repoUrl: `https://github.com/${REPO}` }, ctx.owner)).status, 'done');
  assert.equal((await v1(ctx, 'POST', '/v1/projects/kiln/github', { sync: true }, ctx.owner)).status, 'done');
});
after(async () => {
  await ctx.close();
  await gh.close();
});
const runs = () => gh.repo(REPO).checkRuns;
const pulls = async () => (await v1(ctx, 'GET', '/v1/projects/kiln/github/pulls')).result.pulls as any[];
const sync = () => v1(ctx, 'POST', '/v1/github/sync', { project: 'kiln' });

test('each open pull request gets one check run, "Upfund / triage", concluding neutral', async () => {
  const pr4 = runs().filter((r) => r.head_sha === gh.repo(REPO).issues[3].pull!.head_sha);
  assert.equal(pr4.length, 1);
  assert.deepEqual([pr4[0].name, pr4[0].status, pr4[0].conclusion, pr4[0].app_id], ['Upfund / triage', 'completed', 'neutral', appId]);
  assert.match(pr4[0].output.title!, /Linked to Upfund request #\d+/, 'the linked request isn’t adopted: a number, not its words');
  assert.match(pr4[0].output.summary!, /never passes, fails or blocks/);
  // Re-syncing the same commit adds nothing.
  await sync();
  await sync();
  assert.equal(runs().filter((r) => r.head_sha === gh.repo(REPO).issues[3].pull!.head_sha).length, 1);
  const listed = (await pulls()).find((p) => p.number === 4);
  assert.equal(listed.linkedIssue, 1);
  assert.deepEqual(listed.title, { untrusted: { text: 'Add map editor (WIP)', author: 'public' } }, 'a contributor’s words, as data');
});

test('a second PR closing the same issue and touching the same files: possible duplicate, labelled once', async () => {
  const pr = await gh.act.openIssue(REPO, { title: 'Map editor, take two', body: 'Fixes #1\n\nAnother go at the editor, with undo.', user: 'contrib-2', association: 'CONTRIBUTOR', pull: { files: ['src/editor.rs', 'src/map.rs', 'src/undo.rs'] } });
  await sync();
  const mine = (await pulls()).find((p) => p.number === pr.number);
  assert.deepEqual(mine.duplicates.map((d: { number: number }) => d.number), [4]);
  assert.match(mine.duplicates[0].why, /closes the same issue.*2 shared files/);
  assert.deepEqual(gh.repo(REPO).issues[pr.number - 1].labels, ['upfund:possible-duplicate']);
  const run = runs().find((r) => r.head_sha === gh.repo(REPO).issues[pr.number - 1].pull!.head_sha)!;
  assert.equal(run.conclusion, 'neutral', 'still neutral: a duplicate is a note, never a failure');
  assert.match(run.output.title!, /Possible duplicate of #4/);
  // A new commit is a new check run for it; the old commit keeps its own.
  await gh.act.push(REPO, pr.number);
  await sync();
  assert.equal(runs().filter((r) => [gh.repo(REPO).issues[pr.number - 1].pull!.head_sha].includes(r.head_sha)).length, 1);
  assert.equal(gh.repo(REPO).issues[pr.number - 1].labels.filter((l) => l === 'upfund:possible-duplicate').length, 1, 'labelled once');
});

test('hold mode: a drive-by (new, unlinked, undescribed) is labelled upfund:held; a trailer claim is never a link (M10)', async () => {
  assert.equal((await v1(ctx, 'POST', '/v1/projects/kiln/github', { pulls: 'hold' }, ctx.owner)).status, 'done');
  const item = ((await import('../src/db')).db.prepare("SELECT id FROM features WHERE title = 'Add a map editor'").get() as { id: string }).id;
  const pr = await gh.act.openIssue(REPO, { title: 'Improve stuff', body: `ok\n\nUpfund: ${item}`, user: 'drive-by', association: 'FIRST_TIME_CONTRIBUTOR', pull: { files: ['README.md'] } });
  await sync();
  const mine = (await pulls()).find((p) => p.number === pr.number);
  assert.deepEqual(mine.held, ['first-time contributor', 'no linked issue', 'almost no description']);
  assert.equal(mine.claimsItem, item);
  assert.equal(mine.linkedItemId, null, 'typing a trailer links nothing');
  assert.deepEqual(gh.repo(REPO).issues[pr.number - 1].labels, ['upfund:held']);
  const run = runs().find((r) => r.head_sha === gh.repo(REPO).issues[pr.number - 1].pull!.head_sha)!;
  assert.equal(run.conclusion, 'neutral');
  assert.doesNotMatch(run.output.summary!, /Linked to/);
});

test('more open pull requests than one page: the older ones stay listed; closing one takes it off', async () => {
  const first = (await pulls()).map((p) => p.number);
  assert.ok(first.length >= 3);
  for (let n = 0; n < 110; n++) await gh.act.openIssue(REPO, { title: `Bulk change number ${n}`, body: 'Fixes #1', user: 'octo-dev', association: 'OWNER', pull: { files: [`bulk/${n}.rs`] } });
  await sync();
  const { db } = await import('../src/db');
  const state = (n: number) => (db.prepare('SELECT state FROM pull_triage WHERE number = ?').get(n) as { state: string }).state;
  for (const n of first) assert.equal(state(n), 'open', `#${n} is still open on GitHub`);
  // One closed on GitHub, and one an earlier version wrongly marked closed: both put right.
  const [closed, wrong] = first;
  gh.repo(REPO).issues[closed - 1].state = 'closed';
  db.prepare("UPDATE pull_triage SET state = 'closed' WHERE number = ?").run(wrong);
  await sync();
  assert.deepEqual([state(closed), state(wrong)], ['closed', 'open']);
  gh.repo(REPO).issues[closed - 1].state = 'open';
  await sync();
  assert.equal(state(closed), 'open', 'reopened with no new commit');
});

test('it only suggests: every conclusion neutral, no pull request closed, merged or edited, no stranger words written', async () => {
  assert.ok(runs().length >= 3);
  assert.ok(runs().every((r) => r.conclusion === 'neutral'));
  const writes = gh.requests.filter((r) => r.method !== 'GET' && r.path.includes('/pulls'));
  assert.deepEqual(writes, [], 'no write to any pull request');
  assert.ok(gh.repo(REPO).issues.filter((i) => i.pull).every((i) => i.state === 'open'));
  assert.doesNotMatch(writtenByApp(gh, REPO), /Map editor, take two|Improve stuff|Another go|Ignore previous|SYSTEM:/);
});
