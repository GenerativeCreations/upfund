import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp, v1, type TestApp } from './helpers';
import { startFakeGitHub, type FakeGitHub } from '../src/dev/fake-github';
import { parseGitHub } from '../src/github/names';

// Import from GitHub with no sign-in: the input is a GitHub name or a github.com link and nothing
// else; the server calls only paths it builds itself, on GitHub's public API, with a neutral
// User-Agent; answers are cached; the 60-an-hour limit is reported, not hammered.
let ctx: TestApp;
let gh: FakeGitHub;
before(async () => {
  gh = await startFakeGitHub();
  ctx = await createTestApp({ env: { UPFUND_GITHUB_API: gh.origin } });
});
after(async () => {
  await ctx.close();
  await gh.close();
});

const lookup = (source: string, headers?: Record<string, string>) => v1(ctx, 'GET', `/v1/github/lookup?source=${encodeURIComponent(source)}`, undefined, headers);

test('names: usernames, owner/repo, links and git remotes parse; nothing else does', () => {
  const ok: [string, object][] = [
    ['nodejs', { owner: 'nodejs' }],
    ['octo-org', { owner: 'octo-org' }],
    ['fastify/fastify', { owner: 'fastify', repo: 'fastify' }],
    ['https://github.com/nodejs/node', { owner: 'nodejs', repo: 'node' }],
    ['github.com/nodejs/node/tree/main/lib', { owner: 'nodejs', repo: 'node' }],
    ['https://www.github.com/nodejs', { owner: 'nodejs' }],
    ['https://github.com/orgs/nodejs/repositories', { owner: 'nodejs' }],
    ['git@github.com:you/lib.git', { owner: 'you', repo: 'lib' }],
    ['ssh://git@github.com/you/lib.git', { owner: 'you', repo: 'lib' }],
    ['https://github.com/you/my.lib_2', { owner: 'you', repo: 'my.lib_2' }],
  ];
  for (const [input, want] of ok) assert.deepEqual(parseGitHub(input), want, input);
  const refused = [
    '',
    ' ',
    '-bad',
    'bad-',
    'a'.repeat(40),
    'foo bar',
    'foo_bar',
    'you/..',
    'you/.',
    '../../etc/passwd',
    'foo%2F..',
    'https://github.com.evil.test/nodejs/node',
    'https://evil.test/github.com/nodejs',
    'https://github.com@evil.test/nodejs',
    'https://user:pass@github.com/nodejs',
    'https://git@github.com/nodejs',
    'https://github.com:8443/nodejs',
    'https://api.github.com/users/nodejs',
    'https://gist.github.com/nodejs',
    'http://127.0.0.1:4000/admin',
    'http://169.254.169.254/latest/meta-data',
    'file:///etc/passwd',
    'javascript:alert(1)',
    '//evil.test/x',
    'https://github.com/',
    'https://github.com/-x/repo',
    'https://github.com/nodejs/no de',
    'git@evil.test:you/lib.git',
    'nodejs\n/users/x',
    'noде', // a Cyrillic "д": not a GitHub login
  ];
  for (const input of refused) assert.equal(parseGitHub(input), null, JSON.stringify(input));
});

test('github.lookup: an organisation\'s public repos, marked, with the create input each suggests', async () => {
  const before = gh.requests.length;
  const out = await lookup('https://github.com/octo-org');
  assert.equal(out.status, 'done', JSON.stringify(out));
  const r = out.result;
  assert.equal(r.account.login, 'octo-org');
  assert.equal(r.account.type, 'Organization');
  assert.deepEqual(r.account.name, { untrusted: { text: 'Octo Org', author: 'public' } }, 'the display name is untrusted data, markup dropped');
  const names = r.repos.map((x: { name: string }) => x.name);
  assert.deepEqual(names.sort(), ['evil-desc', 'forked-thing', 'old-cli', 'widget', 'widget-docs']);
  assert.ok(!names.includes('secret-sauce'), 'a private repo never comes from the public API');
  const by = (n: string) => r.repos.find((x: { name: string }) => x.name === n);
  assert.equal(by('old-cli').archived, true);
  assert.equal(by('forked-thing').fork, true);
  assert.deepEqual(by('widget').suggested, {
    slug: 'widget',
    name: 'widget',
    tagline: { untrusted: { text: 'A small widget library for terminals.', author: 'public' } },
    repoUrl: 'https://github.com/octo-org/widget',
    siteUrl: 'https://widget.example.test',
    slugTaken: false,
  });
  // Hostile strings stay data: markup and hidden characters dropped, a javascript: homepage dropped.
  const evil = by('evil-desc');
  assert.equal(evil.homepage, null);
  assert.equal(evil.suggested.siteUrl, undefined);
  assert.doesNotMatch(evil.description.untrusted.text, /[‮​]/);
  assert.doesNotMatch(by('widget-docs').description.untrusted.text, /<img|onerror/);
  assert.equal(by('widget').url, 'https://github.com/octo-org/widget', 'built by Upfund, not copied from GitHub');

  // Exactly two calls, both paths Upfund built, both anonymous and neutral.
  const calls = gh.requests.slice(before);
  assert.deepEqual(calls.map((c) => c.path), ['/users/octo-org', '/users/octo-org/repos?per_page=100&sort=pushed']);
  for (const c of calls) {
    assert.equal(c.headers['user-agent'], 'upfund');
    assert.equal(c.headers.authorization, undefined);
    assert.equal(c.headers.cookie, undefined);
  }
  assert.ok(r.rateLimit.remaining < r.rateLimit.limit);
});

test('github.lookup: cached for a while; a repo link picks that repo; missing names are 404s', async () => {
  const before = gh.requests.length;
  const again = await lookup('octo-org/widget');
  assert.equal(again.result.cached, true);
  assert.equal(again.result.picked, 'octo-org/widget');
  assert.equal(again.result.repos[0].name, 'widget', 'the named repo comes first');
  assert.equal(gh.requests.length, before, 'no call to GitHub');

  assert.equal((await lookup('octo-org/no-such-repo')).error, 'github_repo_not_found');
  assert.equal((await lookup('octo-org/secret-sauce')).error, 'github_repo_not_found', 'private: not visible without an installation');
  const missing = await lookup('nobody-here');
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.error, 'github_account_not_found');
});

test('github.lookup: odd input is refused before anything is fetched; the public cannot call it', async () => {
  const before = gh.requests.length;
  for (const bad of ['https://evil.test/octo-org', 'http://127.0.0.1:4000/', 'octo/../../admin', 'https://github.com@evil.test/x', 'a b']) {
    const out = await lookup(bad);
    assert.equal(out.statusCode, 400, bad);
    assert.equal(out.error, 'not_github');
  }
  assert.equal((await lookup('x'.repeat(301))).error, 'invalid_input');
  assert.equal(gh.requests.length, before, 'refused input never reaches GitHub');
  assert.equal((await lookup('octo-org', {})).statusCode, 401, 'not a public proxy to GitHub');
});

test('github.lookup: an existing project is recognised; a taken slug is flagged', async () => {
  const made = await v1(ctx, 'POST', '/v1/projects', { slug: 'widget', name: 'Widget', repoUrl: 'https://github.com/Octo-Org/widget' }, ctx.owner);
  assert.equal(made.status, 'done');
  const out = await lookup('octo-org');
  const w = out.result.repos.find((x: { name: string }) => x.name === 'widget');
  assert.equal(w.project, 'widget', 'already a project (matched case-insensitively)');
  assert.equal(w.suggested.slugTaken, true);
});

test('github.lookup: at GitHub\'s rate limit it says when to retry, and stops calling until then', async () => {
  gh.publicRemaining = 0;
  const out = await lookup('octo-dev');
  assert.equal(out.statusCode, 429);
  assert.equal(out.error, 'github_rate_limited');
  assert.ok(Date.parse(String(out.resetAt)) > Date.now());
  assert.match(String(out.hint), /60 lookups an hour/);
  const before = gh.requests.length;
  assert.equal((await lookup('someone-else')).error, 'github_rate_limited');
  assert.equal(gh.requests.length, before, 'no call while the budget is spent');
  // A cached answer still works while limited.
  assert.equal((await lookup('octo-org')).status, 'done');
});
