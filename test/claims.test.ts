import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { approve, createTestApp, v1, type TestApp } from './helpers';
import { startFakeGitHub, type FakeGitHub } from '../src/dev/fake-github';
import { connectGitHub, deliverInto, writtenByApp } from './github-helpers';

let ctx: TestApp;
let gh: FakeGitHub;
const REPO = 'octo-dev/kiln';
const DAY = 86_400_000;
let slug = '';

before(async () => {
  gh = await startFakeGitHub({ deliver: deliverInto(() => ctx) });
  ctx = await createTestApp({
    env: { UPFUND_GITHUB_API: gh.origin, UPFUND_GITHUB_WEB: gh.origin, UPFUND_SECRET: 'test-upfund-secret-0123456789-abcdefghijklmnop', UPFUND_WEBHOOK_URL: 'https://hooks.example.test', RATE_LIMIT_MAX: '1000' },
  });
  slug = (await connectGitHub(ctx, gh, ['kiln'])).slug;
  assert.equal((await v1(ctx, 'POST', '/v1/projects', { slug: 'kiln', name: 'Kiln', repoUrl: `https://github.com/${REPO}` }, ctx.owner)).status, 'done');
  assert.equal((await v1(ctx, 'POST', '/v1/projects/kiln/github', { sync: true }, ctx.owner)).status, 'done');
});
after(async () => {
  await ctx.close();
  await gh.close();
});

// Many tests, one minute: start each with GitHub's budget (and Upfund's pace) unspent.
beforeEach(async () => {
  gh.writes.length = 0;
  (await db()).prepare('DELETE FROM tracker_writes').run();
});

const db = async () => (await import('../src/db')).db;
const drain = async () => (await import('../src/trackers/outbox')).drain();
const sync = async () => {
  const r = await v1(ctx, 'POST', '/v1/github/sync', { project: 'kiln' }, ctx.owner);
  assert.equal(r.result.sync.error, undefined, JSON.stringify(r));
};
let n = 0;
async function item(title = `Item ${++n}`) {
  const made = await v1(ctx, 'POST', '/v1/projects/kiln/items', { title, body: 'What done looks like.' }, ctx.owner);
  assert.equal(made.status, 'done', JSON.stringify(made));
  const id = made.result.id ?? made.result.item?.id;
  const out = await v1(ctx, 'POST', `/v1/items/${id}/publish-issue`, {}, ctx.owner);
  assert.equal(out.status, 'done', JSON.stringify(out));
  return { id: id as string, issue: out.result.issue.number as number };
}
const claims = async (id: string, state = 'live') => (await v1(ctx, 'GET', `/v1/projects/kiln/claims?item=${id}&state=${state}`)).result.claims as any[];
const say = async (issue: number, by: string, body: string) => {
  await gh.act.comment(REPO, issue, by, body);
  await drain();
};
/** What Upfund's App wrote on an issue, status comment first, with its hidden markers off. */
const said = (issue: number) => gh.repo(REPO).issues[issue - 1].comments.filter((c) => c.performed_via_github_app).map((c) => c.body.replace(/<!--.*?-->\n?/g, '').replace(/\u200d/g, ''));
const page = async (path: string) => (await ctx.app.inject({ method: 'GET', url: path })).body;
/** Move a claim's clock back (as if it had been made `days` ago). */
async function age(claimId: string, days: number) {
  const d = await db();
  const c = d.prepare('SELECT claimed_at, expires_at, hold_until FROM claims WHERE id = ?').get(claimId) as Record<string, string>;
  const back = (s: string) => new Date(Date.parse(s) - days * DAY).toISOString();
  d.prepare('UPDATE claims SET claimed_at = ?, expires_at = ?, hold_until = ? WHERE id = ?').run(back(c.claimed_at), back(c.expires_at), back(c.hold_until), claimId);
}
const daysLeft = (c: any) => Math.round((Date.parse(c.expiresAt) - Date.now()) / DAY);

test('a comment claims it: the board, the card, the brief and the issue all say who is building it', async () => {
  const it = await item('CSV export');
  assert.match(await page(`/r/${it.id}`), new RegExp(`Comment <code>/upfund claim</code> on issue <a href="https://github.com/octo-dev/kiln/issues/${it.issue}"`));
  await say(it.issue, 'alice', 'I can do this one.\n\n/upfund claim\n');
  const [c] = await claims(it.id);
  assert.deepEqual([c.login, c.state, c.via, c.pull, daysLeft(c)], ['alice', 'active', 'comment', null, 14]);
  const item_ = await page(`/r/${it.id}`);
  assert.match(item_, /Being built by <a href="https:\/\/github\.com\/alice"[^>]*>@alice<\/a>/);
  assert.doesNotMatch(item_, /\/upfund claim/, 'no invitation while it is taken');
  assert.match(await page('/p/kiln'), /Being built by/);
  assert.match(await page('/card/kiln.svg'), /🔨 being built by @alice/);
  const brief = await page(`/r/${it.id}/brief.md`);
  assert.match(brief, /Claimed: @alice until \d{4}-\d\d-\d\d\. Talk to them/);
  assert.match(brief, new RegExp(`Closes #${it.issue}`));
  assert.match(brief, /Upfund-Agent: <name>/);
  const words = said(it.issue);
  assert.match(words.join('\n'), /being built by @alice until \d+ \w+ \d{4}/, 'the status comment');
  assert.match(words.join('\n'), /@alice is building this until .*\n\n- What to build: \[the brief\]/, 'the answer');
  assert.doesNotMatch(writtenByApp(gh, REPO), /(^|[^\u200d`\w])@alice/m, 'nobody is notified by Upfund');
  assert.doesNotMatch(writtenByApp(gh, REPO), /I can do this one/, 'the comment’s words go nowhere');
});

test('a second person is told who has it, once a day; asking again or re-delivering changes nothing', async () => {
  const it = await item();
  await say(it.issue, 'alice', '/upfund claim');
  await say(it.issue, 'bob', '/upfund claim');
  await say(it.issue, 'bob', '/upfund claim');
  assert.deepEqual((await claims(it.id)).map((c) => c.login), ['alice']);
  assert.equal(said(it.issue).filter((w) => /@bob, @alice is building this/.test(w)).length, 1);
  const before = said(it.issue).length;
  await sync(); // the poll reads the same comments the webhooks brought
  await sync();
  assert.equal(said(it.issue).length, before);
  assert.equal((await claims(it.id, 'all')).length, 1);
});

test('only a command on its own line counts: not a quote, a sentence, code, a bot, a pull request or an edit of Upfund’s own', async () => {
  const { commandIn } = await import('../src/github/claims');
  for (const no of ['> /upfund claim', 'type /upfund claim to take it', '    /upfund claim', '```\n/upfund claim\n```', '~~~\n/upfund claim', '/upfund claims', '/upfund', '', null]) assert.equal(commandIn(no), null, String(no));
  assert.equal(commandIn('```\ncode\n```\n/upfund claim'), 'claim');
  assert.equal(commandIn('Sorry!\r\n/Upfund Release  \r\n'), 'release');
  const it = await item();
  await say(it.issue, 'alice', '> /upfund claim\nWhat does this do?');
  assert.deepEqual(await claims(it.id), []);
});

test('only what the maintainer put on the roadmap in their words can be claimed', async () => {
  // Issue 1 is a stranger's request on the community list.
  await say(1, 'alice', '/upfund claim');
  const d = await db();
  const f = d.prepare('SELECT feature_id FROM tracker_links WHERE number = 1').get() as { feature_id: string };
  assert.deepEqual(await claims(f.feature_id), []);
  assert.match(said(1).join('\n'), /isn’t open to build yet/);
  // An issue that isn't on the board gets no answer at all.
  await say(3, 'alice', '/upfund claim');
  assert.deepEqual(said(3), []);
});

test('release: the claimant’s own, by comment; someone else’s is not theirs to release', async () => {
  const it = await item();
  await say(it.issue, 'alice', '/upfund claim');
  await say(it.issue, 'mallory', '/upfund release');
  assert.equal((await claims(it.id)).length, 1);
  await say(it.issue, 'alice', '/upfund release');
  assert.deepEqual(await claims(it.id), []);
  assert.equal((await claims(it.id, 'all'))[0].endedReason, 'by_claimant');
  assert.match(said(it.issue).join('\n'), /@alice released this, so it is open to build again/);
  assert.doesNotMatch(said(it.issue)[0], /being built/, 'the status comment is brought up to date');
  await say(it.issue, 'bob', '/upfund claim');
  assert.deepEqual((await claims(it.id)).map((c) => c.login), ['bob']);
});

test('a draft pull request that closes the issue claims it; an Upfund trailer or a ready one doesn’t', async () => {
  const it = await item();
  const files = { files: ['src/a.ts'] };
  await gh.act.openIssue(REPO, { title: 'Trailer only', body: `Upfund: ${it.id}`, user: 'mallory', pull: { ...files, draft: true } });
  await gh.act.openIssue(REPO, { title: 'Ready', body: `Closes #${it.issue}`, user: 'carol', pull: files });
  assert.deepEqual(await claims(it.id), [], 'M10: a trailer anyone can type links nothing');
  const pr = await gh.act.openIssue(REPO, { title: 'Work', body: `Closes #${it.issue}\n\nUpfund-Agent: Claude Code`, user: 'alice', pull: { ...files, draft: true } });
  await drain();
  const [c] = await claims(it.id);
  assert.deepEqual([c.login, c.via, c.pull.number, c.pull.draft], ['alice', 'pull', pr.number, true]);
  assert.match(await page(`/r/${it.id}`), new RegExp(`draft pull request #${pr.number}`));
  const run = gh.repo(REPO).checkRuns.find((r) => r.head_sha === pr.pull!.head_sha)!;
  assert.match(run.output.summary!, /Declared as built with an agent/);
  assert.equal((await v1(ctx, 'GET', '/v1/projects/kiln/github/pulls')).result.pulls.find((p: any) => p.number === pr.number).agent, 'Claude Code');
  await gh.act.ready(REPO, pr.number);
  assert.equal((await claims(it.id))[0].pull.draft, false, 'ready for review: no new commit needed to notice');
  // Someone else's pull request for it: a neutral note, never a block.
  const late = await gh.act.openIssue(REPO, { title: 'Totally different approach', body: `Closes #${it.issue}`, user: 'dave', pull: { files: ['lib/z.ts', 'lib/y.ts'], draft: true } });
  await drain();
  const note = gh.repo(REPO).checkRuns.find((r) => r.head_sha === late.pull!.head_sha)!;
  assert.equal(note.conclusion, 'neutral');
  assert.match(note.output.summary!.replace(/\u200d/g, ''), new RegExp(`Item claimed by @alice\\. Coordinate on #${it.issue}\\.`));
});

test('a push that changes the work renews the lease; an empty commit doesn’t, and 60 days is the most', async () => {
  const it = await item();
  const pr = await gh.act.openIssue(REPO, { title: 'Lease work', body: `Closes #${it.issue}`, user: 'erin', pull: { files: ['src/lease.ts'], draft: true } });
  const id = (await claims(it.id))[0].id;
  await age(id, 10);
  assert.equal(daysLeft((await claims(it.id))[0]), 4);
  await gh.act.push(REPO, pr.number); // a new commit, the same diff
  assert.equal(daysLeft((await claims(it.id))[0]), 4, 'an empty commit is not work');
  await gh.act.push(REPO, pr.number, ['src/lease.ts', 'src/more.ts']);
  assert.equal(daysLeft((await claims(it.id))[0]), 14);
  await age(id, 13);
  await gh.act.push(REPO, pr.number, ['src/lease.ts', 'src/x.ts']);
  await age(id, 13);
  await gh.act.push(REPO, pr.number, ['src/lease.ts', 'src/y.ts']);
  await age(id, 13);
  await gh.act.push(REPO, pr.number, ['src/lease.ts', 'src/z.ts']); // 49 days in: 11 left of 60
  assert.equal(daysLeft((await claims(it.id))[0]), 11);
  // Only the maintainer goes past it.
  const more = await v1(ctx, 'POST', `/v1/claims/${id}/extend`, { days: 20 }, ctx.owner);
  assert.equal(more.status, 'done', JSON.stringify(more));
  assert.equal(daysLeft((await claims(it.id))[0]), 31);
});

test('a lease that runs out is released and said on the issue; the same draft needs new work, and 60 days in all is the end of it', async () => {
  const it = await item();
  const pr = await gh.act.openIssue(REPO, { title: 'Gone quiet', body: `Closes #${it.issue}`, user: 'frank', pull: { files: ['src/q.ts'], draft: true } });
  const id = (await claims(it.id))[0].id;
  await age(id, 15);
  assert.deepEqual(await claims(it.id), [], 'over the moment it lapses, before any sweep');
  assert.doesNotMatch(await page(`/r/${it.id}`), /class="upf-claim"/);
  await sync();
  assert.equal((await claims(it.id, 'all'))[0].endedReason, 'expired');
  assert.match(said(it.issue).join('\n'), /The claim by @frank ran out without new work/);
  await sync();
  assert.deepEqual(await claims(it.id), [], 'the draft still being open is not a new claim');
  await gh.act.push(REPO, pr.number, ['src/q.ts', 'src/r.ts']);
  assert.equal((await claims(it.id)).length, 1, 'new work is');
  (await db()).prepare("UPDATE claims SET claimed_at = ? WHERE id = ?").run(new Date(Date.now() - 100 * DAY).toISOString(), id);
  await say(it.issue, 'frank', '/upfund release');
  await say(it.issue, 'frank', '/upfund claim');
  assert.deepEqual(await claims(it.id), []);
  assert.match(said(it.issue).join('\n'), /@frank, the maintainer assigns this one/);
});

test('an account under 30 days old holds one item at a time; one GitHub can’t date counts as new', async () => {
  gh.joined.set('newbie', new Date(Date.now() - 5 * DAY).toISOString());
  gh.joined.set('undated', 'not a date');
  const [a, b] = [await item(), await item()];
  for (const who of ['newbie', 'undated']) {
    await say(a.issue, who, '/upfund claim');
    await say(b.issue, who, '/upfund claim');
    assert.deepEqual((await claims(a.id)).map((c) => c.login), [who]);
    assert.deepEqual(await claims(b.id), []);
    assert.match(said(b.issue).join('\n'), new RegExp(`@${who}, new GitHub accounts can hold one item at a time`));
    await say(a.issue, who, '/upfund release');
  }
  await say(a.issue, 'veteran', '/upfund claim');
  await say(b.issue, 'veteran', '/upfund claim');
  assert.equal((await claims(b.id)).length, 1);
});

test('merged: the claim becomes the credit on the shipped item, and a vouch is only suggested', async () => {
  const it = await item('Dark mode');
  await say(it.issue, 'grace', '/upfund claim');
  const pr = await gh.act.openIssue(REPO, { title: 'Dark mode', body: `Closes #${it.issue}`, user: 'grace', pull: { files: ['src/dark.css'] } });
  assert.equal((await claims(it.id))[0].pull.number, pr.number, 'their first pull request carries the claim, draft or not');
  await gh.act.merge(REPO, pr.number);
  await drain();
  const [c] = await claims(it.id);
  assert.deepEqual([c.state, c.expiresAt], ['built', null]);
  assert.deepEqual(c.suggestVouch, { project: 'kiln', handle: 'grace', action: 'vouch', reason: `built kiln #${c.itemNumber} in #${pr.number}` });
  const v = await v1(ctx, 'POST', '/v1/projects/kiln/vouch', { handle: c.suggestVouch.handle, action: 'vouch', reason: c.suggestVouch.reason }, ctx.owner);
  assert.match(v.result.line, /grace built kiln/);
  const ready = await v1(ctx, 'GET', '/v1/projects/kiln/context');
  assert.ok(ready.result.ids.claimsBuilt.includes(it.id), 'the briefing says it waits to be shipped');
  (await db()).prepare("UPDATE features SET status = 'shipped', shipped_at = ? WHERE id = ?").run(new Date().toISOString(), it.id);
  await sync();
  assert.match(await page(`/r/${it.id}`), new RegExp(`Built by <a [^>]*>@grace</a> · <a [^>]*>pull request #${pr.number}</a>`));
  assert.match(said(it.issue)[0], new RegExp(`shipped.*\\n\\nbuilt by @grace in #${pr.number}`));
});

test('shipped without their pull request: a claim alone earns no credit (M10)', async () => {
  const it = await item();
  await say(it.issue, 'squatter', '/upfund claim');
  (await db()).prepare("UPDATE features SET status = 'shipped', shipped_at = ? WHERE id = ?").run(new Date().toISOString(), it.id);
  await sync();
  assert.equal((await claims(it.id, 'all'))[0].endedReason, 'not_merged');
  assert.doesNotMatch(await page(`/r/${it.id}`), /squatter/);
});

test('a pull request closed without merging: the lease runs on without it', async () => {
  const it = await item();
  const pr = await gh.act.openIssue(REPO, { title: 'Oops', body: `Closes #${it.issue}`, user: 'heidi', pull: { files: ['src/o.ts'], draft: true } });
  await gh.act.close(REPO, pr.number, 'not_planned', 'heidi');
  const [c] = await claims(it.id);
  assert.deepEqual([c.login, c.state, c.pull], ['heidi', 'active', null]);
});

test('the maintainer assigns, extends and releases; an agent’s assign and release wait for their confirm', async () => {
  const it = await item();
  const asked = await v1(ctx, 'POST', `/v1/items/${it.id}/claims`, { login: '@ivan', days: 30 });
  assert.equal(asked.statusCode, 202);
  assert.match(asked.approval!.effect, /Assigns @ivan to build #\d+ for 30 days/);
  assert.deepEqual(await claims(it.id), []);
  assert.equal((await approve(ctx, asked.approval!.id)).status, 'done');
  const [c] = await claims(it.id);
  assert.deepEqual([c.login, c.via, daysLeft(c)], ['ivan', 'maintainer', 30]);
  assert.match(said(it.issue).join('\n'), /@ivan is building this until/);
  assert.equal((await v1(ctx, 'POST', `/v1/items/${it.id}/claims`, { login: 'judy' }, ctx.owner)).error, 'already_claimed');
  assert.equal((await v1(ctx, 'POST', `/v1/items/${it.id}/claims`, { login: 'not--ok--' }, ctx.owner)).error, 'bad_handle');
  assert.equal((await v1(ctx, 'POST', `/v1/claims/${c.id}/extend`, {})).status, 'done', 'an agent may give more time');
  assert.equal(daysLeft((await claims(it.id))[0]), 37);
  assert.equal((await v1(ctx, 'POST', `/v1/claims/${c.id}/release`, {})).statusCode, 202);
  assert.equal((await v1(ctx, 'POST', `/v1/claims/${c.id}/release`, {}, ctx.owner)).status, 'done');
  assert.equal((await v1(ctx, 'POST', `/v1/claims/${c.id}/release`, {}, ctx.owner)).error, 'claim_over');
  // Revoked: they can't take it back alone, but the maintainer can hand it back.
  await say(it.issue, 'ivan', '/upfund claim');
  assert.deepEqual(await claims(it.id), []);
  assert.equal((await v1(ctx, 'POST', `/v1/items/${it.id}/claims`, { login: 'ivan' }, ctx.owner)).status, 'done');
  const log = (await db()).prepare("SELECT action, actor FROM decisions WHERE subject = 'claim' AND feature_id = ? ORDER BY created_at, rowid").all(it.id) as { action: string; actor: string }[];
  assert.deepEqual(log.map((l) => `${l.action} ${l.actor}`), ['claim maintainer', 'claim_extended triage', 'claim_released maintainer', 'claim maintainer']);
});

test('settings: more people per item, a longer lease, or no claiming at all', async () => {
  const set = (body: object) => v1(ctx, 'POST', '/v1/projects/kiln/github', body, ctx.owner);
  assert.equal((await set({ claimsPerItem: 2, claimLeaseDays: 21 })).status, 'done');
  const it = await item();
  await say(it.issue, 'alice', '/upfund claim');
  await say(it.issue, 'bob', '/upfund claim');
  await say(it.issue, 'carol', '/upfund claim');
  const live = await claims(it.id);
  assert.deepEqual(live.map((c) => c.login).sort(), ['alice', 'bob']);
  assert.equal(daysLeft(live[0]), 21);
  assert.equal((await set({ claims: false, claimsPerItem: 1, claimLeaseDays: 14 })).status, 'done');
  const other = await item();
  await say(other.issue, 'dave', '/upfund claim');
  assert.deepEqual(await claims(other.id), []);
  assert.doesNotMatch(await page(`/r/${other.id}`), /upfund claim/);
  assert.equal((await v1(ctx, 'POST', `/v1/items/${other.id}/claims`, { login: 'dave' }, ctx.owner)).status, 'done', 'the maintainer still can');
  assert.equal((await set({ claims: true })).status, 'done');
});

test('claims turned off with an answer still queued: a contributor gets none, the maintainer’s own assignment is still said', async () => {
  const set = (body: object) => v1(ctx, 'POST', '/v1/projects/kiln/github', body, ctx.owner);
  const { assign, onComment } = await import('../src/github/claims');
  const { trackerRepo } = await import('../src/trackers/store');
  const d = await db();
  const [theirs, refused, mine] = [await item(), await item(), await item()];
  const tr = trackerRepo((d.prepare("SELECT id FROM projects WHERE slug = 'kiln'").get() as { id: string }).id)!;
  const comment = (id: number, login: string) => ({ id, body: '/upfund claim', user: { login, type: 'User' } });
  // Queued, not sent yet: a claim, a refusal, and the maintainer's own assignment.
  assert.equal(await onComment(tr, theirs.issue, comment(9_000_001, 'alice')), 'claimed');
  assign(refused.id, 'erin');
  assert.equal(await onComment(tr, refused.issue, comment(9_000_002, 'bob')), 'refused:taken');
  assign(mine.id, 'frank');
  assert.equal((await set({ claims: false })).status, 'done');
  await drain();
  const answers = (issue: number) => said(issue).filter((w) => /is building this|open to build again/.test(w));
  assert.deepEqual(answers(theirs.issue), [], 'no answer to a claim once claims are off');
  assert.equal(answers(refused.issue).length, 1, 'erin’s assignment, and nothing to bob');
  assert.doesNotMatch(answers(refused.issue)[0], /@bob/);
  assert.match(answers(mine.issue).join('\n'), /@frank is building this until/);
  // Assigned while claims are off, and released by the maintainer: both are theirs to say.
  const later = await item();
  const c = (await v1(ctx, 'POST', `/v1/items/${later.id}/claims`, { login: 'grace' }, ctx.owner)).result;
  assert.equal((await v1(ctx, 'POST', `/v1/claims/${c.id}/release`, {}, ctx.owner)).status, 'done');
  assert.match(answers(later.issue).join('\n'), /@grace is building this until[\s\S]*The maintainer released the claim by @grace/);
  assert.doesNotMatch(answers(later.issue).join('\n'), /`\/upfund/, 'and neither offers a command that nothing answers');
  assert.equal((await set({ claims: true })).status, 'done');
});

test('a private repo’s builders stay private; how to build here goes in the brief', async () => {
  const it = await item();
  await say(it.issue, 'alice', '/upfund claim');
  (await db()).prepare('UPDATE tracker_repos SET private = 1').run();
  assert.doesNotMatch(await page(`/r/${it.id}`), /alice/);
  assert.doesNotMatch(await page(`/r/${it.id}/brief.md`), /alice|github\.com/);
  (await db()).prepare('UPDATE tracker_repos SET private = 0').run();
  const cfg = await v1(ctx, 'GET', '/v1/projects/kiln/config');
  const r = await v1(ctx, 'POST', '/v1/projects/kiln/config/display', { revision: cfg.result.revision, changes: { buildNotes: 'Run the tests first.\nNo new dependencies.' } }, ctx.owner);
  assert.equal(r.status, 'done', JSON.stringify(r));
  assert.match(await page(`/r/${it.id}/brief.md`), /## How we build here\n\nRun the tests first\.\nNo new dependencies\./);
});

test('without webhooks, a poll finds the comment; one typed before the first pass is history', async () => {
  const it = await item();
  const d = await db();
  d.prepare('UPDATE tracker_repos SET claims_cursor = NULL').run();
  const app = [...gh.apps.values()].find((a) => a.slug === slug)!;
  app.manifest.hook_attributes.active = false;
  await gh.act.comment(REPO, it.issue, 'old', '/upfund claim');
  await new Promise((r) => setTimeout(r, 5));
  await sync();
  assert.deepEqual(await claims(it.id), []);
  await gh.act.comment(REPO, it.issue, 'alice', '/upfund claim');
  await sync();
  assert.deepEqual((await claims(it.id)).map((c) => c.login), ['alice']);
  app.manifest.hook_attributes.active = true;
});
