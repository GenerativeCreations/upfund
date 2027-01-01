import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT, createTestApp, v1, type TestApp } from './helpers';
import { startFakeGitHub, type FakeGitHub } from '../src/dev/fake-github';

let ctx: TestApp;
let gh: FakeGitHub;
before(async () => {
  gh = await startFakeGitHub();
  ctx = await createTestApp({ env: { UPFUND_GITHUB_API: gh.origin, UPFUND_GITHUB_WEB: gh.origin } });
});
after(async () => {
  await ctx.close();
  await gh.close();
});

const create = (slug: string, repoUrl: string, extra: object = {}, who: Record<string, string> = ctx.owner) => v1(ctx, 'POST', '/v1/projects', { slug, name: slug, repoUrl, ...extra }, who);
const visibility = async (slug: string) => ((await import('../src/db')).db.prepare('SELECT repo_visibility, repo_checked_at FROM projects WHERE slug = ?').get(slug) as { repo_visibility: string | null; repo_checked_at: string | null });
const repoCalls = () => gh.requests.filter((r) => r.path.startsWith('/repos/')).map((r) => r.path);

test('a repo GitHub confirms public needs no tick, and the answer is recorded', async () => {
  const made = await create('widget', 'https://github.com/octo-org/widget');
  assert.equal(made.status, 'done', JSON.stringify(made));
  assert.equal((await visibility('widget')).repo_visibility, 'public');
  assert.ok((await visibility('widget')).repo_checked_at);
  assert.ok(repoCalls().includes('/repos/octo-org/widget'));
});

test('a 404 (private or missing: GitHub says the same to a stranger) needs the tick, with plain words', async () => {
  const refused = await create('private-notes', 'https://github.com/octo-dev/private-notes');
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.error, 'private_repo_needs_confirm');
  assert.equal(refused.visibility, 'unknown');
  assert.equal(refused.reason, 'not_found');
  assert.match(String(refused.wording), /GitHub doesn’t show octo-dev\/private-notes publicly\. If it’s private, its name and link will appear on your public board\./);
  const ticked = await create('private-notes', 'https://github.com/octo-dev/private-notes', { confirmPrivate: true });
  assert.equal(ticked.status, 'done');
  assert.equal((await visibility('private-notes')).repo_visibility, 'unknown');
  assert.equal((await create('ghost', 'https://github.com/octo-org/no-such-repo')).error, 'private_repo_needs_confirm');
});

test('a rate-limited check needs the tick (fails closed)', async () => {
  const { resetBudgets } = await import('../src/github/client');
  gh.publicRemaining = 0;
  try {
    const r = await create('limited', 'https://github.com/octo-org/widget-docs');
    assert.equal(r.error, 'private_repo_needs_confirm');
    assert.equal(r.reason, 'rate_limited');
    assert.match(String(r.wording), /lookup limit was reached/);
  } finally {
    gh.publicRemaining = 60;
    resetBudgets();
    (await import('../src/db')).db.prepare("DELETE FROM cache WHERE key LIKE 'github:visibility:%'").run();
  }
});

test('a network failure needs the tick (fails closed)', async () => {
  process.env.UPFUND_GITHUB_API = 'http://127.0.0.1:9';
  try {
    const r = await create('offline', 'https://github.com/octo-org/old-cli');
    assert.equal(r.error, 'private_repo_needs_confirm');
    assert.equal(r.reason, 'unreachable');
    assert.match(String(r.wording), /couldn’t be reached/);
  } finally {
    process.env.UPFUND_GITHUB_API = gh.origin;
    (await import('../src/db')).db.prepare("DELETE FROM cache WHERE key LIKE 'github:visibility:%'").run();
  }
});

test("an agent's proposal says the repo isn't publicly visible, so the maintainer sees it before the one click", async () => {
  assert.equal((await create('agent-private', 'https://github.com/octo-dev/private-notes', {}, AGENT)).error, 'private_repo_needs_confirm', 'refused at once without the tick');
  const asked = await create('agent-private', 'https://github.com/octo-dev/private-notes', { confirmPrivate: true }, AGENT);
  assert.equal(asked.statusCode, 202);
  assert.match(asked.approval!.effect, /octo-dev\/private-notes is not publicly visible on GitHub: if it's private, its name and link become public/);
  const pub = await create('agent-public', 'https://github.com/octo-org/widget', {}, AGENT);
  assert.equal(pub.statusCode, 202);
  assert.doesNotMatch(pub.approval!.effect, /not publicly visible|PRIVATE/);
  // projects.update carries the same warning.
  const upd = await v1(ctx, 'POST', '/v1/projects/widget', { repoUrl: 'https://github.com/octo-org/nope', confirmPrivate: true });
  assert.match(upd.approval!.effect, /not publicly visible on GitHub/);
});

test('the input cannot steer the request: only /repos/<owner>/<repo>, built from the checked names', async () => {
  const before = gh.requests.length;
  const tries = [
    'https://github.com/octo-org/widget/../../app-manifests/x/conversions',
    'https://github.com/octo-org/widget?next=/app/installations',
    'https://github.com/octo-org/wid%2F..%2F..%2Fapp',
    'https://github.com.evil.example/octo-org/widget',
    'https://evil.example/repos/octo-org/widget',
    'https://github.com@evil.example/octo-org/widget',
    'http://127.0.0.1:9/repos/octo-org/widget',
  ];
  for (const [n, repoUrl] of tries.entries()) await v1(ctx, 'POST', '/v1/projects', { slug: `ssrf-${n}`, name: 'x', repoUrl, confirmPrivate: true }, ctx.owner);
  const paths = gh.requests.slice(before).map((r) => r.path);
  for (const p of paths) assert.match(p, /^\/repos\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, `unexpected call ${p}`);
  // A dot-segment resolves inside the link (github.com/app-manifests/x) and is still only ever a
  // /repos/<owner>/<repo> lookup; another host, credentials or an encoded slash are never looked up.
  assert.ok(paths.length <= 1, JSON.stringify(paths));
  const odd = await create('odd', 'https://github.com/octo-org/wid%2F..%2Fapp');
  assert.equal(odd.error, 'private_repo_needs_confirm', 'a github.com link that is not a repo is never assumed public');
  // A link to another host isn't a GitHub repo: nothing to check, no tick.
  assert.equal((await create('elsewhere', 'https://gitlab.example/acme/lib')).status, 'done');
  assert.equal((await visibility('elsewhere')).repo_visibility, 'not_github');
});
