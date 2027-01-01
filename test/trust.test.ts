import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createTestApp, v1, type TestApp } from './helpers';
import { FIXTURE_ACCOUNTS, startFakeGitHub, type FakeAccount, type FakeGitHub } from '../src/dev/fake-github';
import { connectGitHub } from './github-helpers';

// Circles of trust, built on Vouch's VOUCHED.td. Ring 0: write access to the repo. Ring 1: the
// repo's own list. Ring 2: the lists of repos that ring 0/1 people MAINTAIN, and sources named by the
// maintainer. Ring 3: one more hop (off unless depth 3). Shortest path wins; a denouncement in the
// project's own list holds the person in triage, one elsewhere is only a warning. Lists are read
// without signing in (the App has no Contents permission). Trust changes triage only.
let ctx: TestApp;
let gh: FakeGitHub;
const REPO = 'octo-dev/kiln';
const user = (login: string, repos: FakeAccount['repos']): FakeAccount => ({ login, type: 'User', repos });

before(async () => {
  gh = await startFakeGitHub({
    publicLimit: 5000,
    accounts: [
      ...FIXTURE_ACCOUNTS,
      user('alice', [{ name: 'tools', stargazers_count: 50 }, { name: 'forked', fork: true, stargazers_count: 900 }, { name: 'old', archived: true, stargazers_count: 800 }]),
      user('helper', [{ name: 'lib', stargazers_count: 5 }]),
      user('dan', [{ name: 'proj', stargazers_count: 1 }]),
      user('erin', [{ name: 'x', stargazers_count: 1 }]),
      { login: 'term-org', type: 'Organization', repos: [{ name: 'term', stargazers_count: 4000 }] },
      user('s1', [{ name: 'r' }]),
      user('s2', [{ name: 'r' }]),
      user('s3', [{ name: 'r' }]),
    ],
  });
  gh.putFile(REPO, 'VOUCHED.td', '# kiln: vouched contributors\n\nalice\nbob\n-mallory spammed twelve PRs\n');
  gh.putFile('alice/tools', 'VOUCHED.td', 'bob\ndan\n-harry impersonated a maintainer\n');
  gh.putFile('alice/forked', 'VOUCHED.td', 'forky\n');
  gh.putFile('alice/old', 'VOUCHED.td', 'oldie\n');
  gh.putFile('helper/lib', '.github/VOUCHED.td', 'erin\n-alice we disagree about tabs\n');
  gh.putFile('dan/proj', 'VOUCHED.td', 'frank\ngina\n');
  gh.putFile('erin/x', 'VOUCHED.td', 'ivan\n');
  gh.putFile('term-org/term', 'VOUCHED.td', 'gina\n-mallory2 bot account\n');
  // A Sybil clique: everyone vouches for everyone, and nobody trusted vouches for any of them.
  gh.putFile('s1/r', 'VOUCHED.td', 's2\ns3\n');
  gh.putFile('s2/r', 'VOUCHED.td', 's1\ns3\n');
  gh.putFile('s3/r', 'VOUCHED.td', 's1\ns2\n');
  ctx = await createTestApp({ env: { UPFUND_GITHUB_API: gh.origin, UPFUND_GITHUB_WEB: gh.origin, UPFUND_SECRET: 'test-upfund-secret-0123456789-abcdefghijklmnop' } });
  await connectGitHub(ctx, gh, ['kiln', 'private-notes']);
  assert.equal((await v1(ctx, 'POST', '/v1/projects', { slug: 'kiln', name: 'Kiln', repoUrl: `https://github.com/${REPO}` }, ctx.owner)).status, 'done');
});
after(async () => {
  await ctx.close();
  await gh.close();
});

const owner = (m: 'GET' | 'POST', url: string, body?: object) => v1(ctx, m, url, body, ctx.owner);
const agent = (m: 'GET' | 'POST', url: string, body?: object) => v1(ctx, m, url, body);
const revision = async (slug = 'kiln') => (await owner('GET', `/v1/projects/${slug}/config`)).result.revision as number;
const setTrust = async (changes: object, slug = 'kiln') => {
  const r = await owner('POST', `/v1/projects/${slug}/config/trust`, { revision: await revision(slug), changes });
  assert.equal(r.status, 'done', JSON.stringify(r));
  return r.result;
};
const check = async (handle: string, slug = 'kiln') => (await agent('GET', `/v1/projects/${slug}/trust/people/${handle}`)).result;
const ring = async (handle: string) => (await check(handle)).ring;
const contentsCalls = (from = 0) => gh.requests.slice(from).filter((r) => r.path.includes('/contents/'));

test('off by default: nobody has a ring, and nothing is read', async () => {
  assert.equal((await check('alice')).enabled, false);
  assert.equal(contentsCalls().length, 0);
});

test('rings 0–2, their weights and paths; forks and archived repos are not "maintained"; a Sybil clique gains nothing', async () => {
  await setTrust({ enabled: true, sources: ['term-org/term'] });
  const expect: Record<string, [number | null, number]> = {
    'octo-dev': [0, 1], // owns the repo (admin)
    helper: [0, 1], // write access
    triager: [null, 0], // triage access is not write
    alice: [1, 1],
    bob: [1, 1],
    dan: [2, 0.5], // alice/tools, a repo alice maintains
    erin: [2, 0.5], // helper/lib, a repo a collaborator maintains
    gina: [2, 0.5], // a source the maintainer named
    forky: [null, 0], // only in alice's fork: a copy of someone else's list, not hers
    oldie: [null, 0], // only in an archived repo
    frank: [null, 0], // ring 3: depth is 2
    ivan: [null, 0], // erin is merely vouched (ring 2): her own repo extends nothing
    s1: [null, 0],
    s2: [null, 0],
    s3: [null, 0],
  };
  for (const [h, [r, w]] of Object.entries(expect)) {
    const c = await check(h);
    assert.deepEqual([c.ring, c.weight], [r, w], h);
  }
  const dan = await check('dan');
  assert.equal(dan.badge, 'vouched · ring 2');
  assert.deepEqual(
    dan.path.map((s: any) => [s.kind, s.by ?? null, s.file ? `${s.file.repo}/${s.file.path}` : null, Boolean(s.file?.sha), Boolean(s.file?.etag)]),
    [
      ['vouched', null, 'octo-dev/kiln/VOUCHED.td', true, true],
      ['vouched', 'alice', 'alice/tools/VOUCHED.td', true, true],
    ],
    'every step carries its file and version',
  );
  assert.match(dan.why, /^Ring 2: @dan is vouched for by @alice in alice\/tools\/VOUCHED\.td, a repo @alice maintains; @alice is vouched for in your octo-dev\/kiln\/VOUCHED\.td\.$/);
  const erin = await check('erin');
  assert.deepEqual(erin.path.map((s: any) => s.kind), ['maintainer', 'vouched']);
  assert.match(erin.why, /@helper has write access to octo-dev\/kiln/);
  assert.equal((await check('gina')).path[0].named, true);
  const read = new Set(contentsCalls().map((r) => r.path.split('/contents/')[0]));
  for (const never of ['/repos/alice/forked', '/repos/alice/old', '/repos/s1/r', '/repos/s2/r', '/repos/s3/r', '/repos/erin/x', '/repos/dan/proj'])
    assert.ok(!read.has(never), `${never} is never read at depth 2`);
});

test('the shortest path wins: ring 1 beats ring 2, and a ring 2 path beats ring 3', async () => {
  const bob = await check('bob');
  assert.equal(bob.ring, 1, 'in the own list and in alice/tools: the own list');
  assert.equal(bob.path.length, 1);
  await setTrust({ depth: 3 });
  assert.deepEqual([await ring('frank'), (await check('frank')).weight], [3, 0.25], 'depth 3: one more hop');
  assert.equal(await ring('ivan'), 3, 'at depth 3 a ring 2 person’s own repo counts');
  const gina = await check('gina');
  assert.equal(gina.ring, 2, 'named source (ring 2) beats dan/proj (ring 3)');
  assert.equal(gina.path.length, 1);
  await setTrust({ depth: 1 });
  assert.deepEqual([await ring('alice'), await ring('dan'), await ring('gina')], [1, null, null], 'depth 1: collaborators and your own list only');
  await setTrust({ depth: 2, weights: { ring1: 0.8, ring2: 0.4 } });
  assert.deepEqual([(await check('alice')).weight, (await check('dan')).weight, (await check('helper')).weight], [0.8, 0.4, 1], 'weights are settings; ring 0 is always 1');
  assert.equal((await owner('POST', '/v1/projects/kiln/config/trust', { revision: await revision(), changes: { depth: 4 } })).error, 'invalid_trust_setting');
  assert.equal((await owner('POST', '/v1/projects/kiln/config/trust', { revision: await revision(), changes: { weights: { ring2: 2 } } })).error, 'invalid_trust_setting');
  assert.equal((await owner('POST', '/v1/projects/kiln/config/trust', { revision: 1, changes: { depth: 3 } })).error, 'config_revision_behind');
  await setTrust({ weights: { ring1: 1, ring2: 0.5 } });
});

test('denounced in your own list: held in triage; in someone else’s: a warning only', async () => {
  const mallory = await check('mallory');
  assert.equal(mallory.ring, null);
  assert.equal(mallory.weight, 0);
  assert.equal(mallory.badge, 'denounced · held');
  assert.deepEqual(mallory.denounced, { reason: 'spammed twelve PRs', file: mallory.denounced.file, by: null, source: 'maintainer' }, 'your own words, plain');
  const harry = await check('harry');
  assert.equal(harry.ring, null);
  assert.equal(harry.denounced, null, 'not a penalty');
  assert.deepEqual(harry.warnings.map((w: any) => [w.by, w.reason]), [['alice', { untrusted: { text: 'impersonated a maintainer', author: 'public' } }]], 'someone else’s reason is data');
  const alice = await check('alice');
  assert.equal(alice.ring, 1, 'denounced in helper/lib: she stays ring 1');
  assert.equal(alice.warnings.length, 1);
  assert.equal((await check('mallory2')).warnings[0].by, 'term-org/term');

  // Pull request triage: first-time contributors who are ring 0/1 aren't held for it; a denounced
  // author always is (and GitHub is never told why).
  assert.equal((await owner('POST', '/v1/projects/kiln/github', { sync: true, pulls: 'hold' })).status, 'done');
  const pr = async (login: string, title: string) => (await gh.act.openIssue(REPO, { title, body: 'tiny', user: login, association: 'FIRST_TIME_CONTRIBUTOR', pull: { files: [`docs/${login}.md`] } })).number;
  const nAlice = await pr('alice', 'Fix a typo');
  const nStranger = await pr('someone-new', 'Fix another typo');
  const nMallory = await pr('mallory', 'Rewrite everything');
  const nHarry = await pr('harry', 'Tweak the readme');
  await owner('POST', '/v1/github/sync', { project: 'kiln' });
  await (await import('../src/trackers/outbox')).drain();
  const pulls = (await agent('GET', '/v1/projects/kiln/github/pulls')).result.pulls as any[];
  const by = (n: number) => pulls.find((p) => p.number === n);
  assert.deepEqual(by(nAlice).held, [], 'ring 1: not a first-time drive-by');
  assert.deepEqual(by(nStranger).held, ['first-time contributor', 'no linked issue', 'almost no description']);
  assert.equal(by(nMallory).held[0], 'denounced in your VOUCHED.td');
  assert.deepEqual(by(nHarry).held, ['first-time contributor', 'no linked issue', 'almost no description'], 'denounced elsewhere: treated like anyone new');
  assert.equal(by(nAlice).trust.badge, 'vouched · ring 1');
  assert.ok(pulls.findIndex((p) => p.number === nAlice) < pulls.findIndex((p) => p.number === nStranger), 'trusted authors first');
  assert.deepEqual(gh.repo(REPO).issues[nMallory - 1].labels, ['upfund:held']);
  const run = gh.repo(REPO).checkRuns.filter((c) => c.head_sha === gh.repo(REPO).issues[nMallory - 1].pull!.head_sha).at(-1)!;
  assert.doesNotMatch(JSON.stringify(run.output), /denounc|VOUCHED/i, 'the public check run never says why');
  assert.equal(run.conclusion, 'neutral');
});

test('re-reading: unchanged lists cost nothing (ETag), and a removal upstream disappears', async () => {
  const before = gh.publicRemaining;
  const from = gh.requests.length;
  const r = await owner('POST', '/v1/projects/kiln/trust/refresh', {});
  assert.equal(r.status, 'done', JSON.stringify(r));
  const calls = contentsCalls(from);
  const known = calls.filter((c) => c.headers['if-none-match']);
  assert.deepEqual(known.map((c) => c.path.split('/contents/')[0]).sort(), ['/repos/alice/tools', '/repos/helper/lib', '/repos/octo-dev/kiln', '/repos/term-org/term'], 'every list found before is re-read conditionally');
  assert.ok(!calls.some((c) => c.path.endsWith('/helper/lib/contents/VOUCHED.td')), 'where it was found last time first');
  const listings = gh.requests.slice(from).filter((c) => /^\/users\/[^/]+\/repos/.test(c.path)).length;
  assert.equal(before - gh.publicRemaining, listings + calls.length - known.length, 'unchanged files cost nothing (304s)');
  gh.putFile('alice/tools', 'VOUCHED.td', 'bob\n-harry impersonated a maintainer\n');
  await owner('POST', '/v1/projects/kiln/trust/refresh', {});
  assert.equal(await ring('dan'), null, 'alice took dan off her list: gone');
  gh.putFile('alice/tools', 'VOUCHED.td', 'bob\ndan\n-harry impersonated a maintainer\n');
  await owner('POST', '/v1/projects/kiln/trust/refresh', {});
  assert.equal(await ring('dan'), 2);
});

test('rate-aware: a pass stops at its call cap and says so; the next pass finishes', async () => {
  const { db } = await import('../src/db');
  db.exec('DELETE FROM trust_files; DELETE FROM trust_accounts;');
  const { refreshTrust } = await import('../src/trust/refresh');
  const { projectBySlug } = await import('../src/registry/ops/common');
  const first = await refreshTrust(projectBySlug('kiln').id, { maxCalls: 3 });
  assert.equal(first.enabled && first.partial, true);
  assert.equal((await agent('GET', '/v1/projects/kiln/trust')).result.partial, true);
  const second = await refreshTrust(projectBySlug('kiln').id);
  assert.equal(second.enabled && second.partial, false);
  assert.equal(await ring('dan'), 2);
});

test('merged pull requests count as ring 1 only when turned on', async () => {
  await gh.act.merge(REPO, 4); // contrib-1's map editor
  assert.equal(await ring('contrib-1'), null);
  await setTrust({ mergedPrs: true });
  const c = await check('contrib-1');
  assert.deepEqual([c.ring, c.badge, c.path[0].kind, c.path[0].number], [1, 'merged PR · ring 1', 'merged_pr', 4]);
  await setTrust({ mergedPrs: false });
  assert.equal(await ring('contrib-1'), null);
});

test('a private repo: its list can’t be read without Contents, said plainly; the pasted list is the fallback', async () => {
  const made = await owner('POST', '/v1/projects', { slug: 'notes', name: 'Notes', repoUrl: 'https://github.com/octo-dev/private-notes', confirmPrivate: true });
  assert.equal(made.status, 'done', JSON.stringify(made));
  const from = gh.requests.length;
  await setTrust({ enabled: true }, 'notes');
  assert.ok(!contentsCalls(from).some((r) => r.path.includes('private-notes')), 'never asked for');
  const own = (await agent('GET', '/v1/projects/notes/trust')).result.sources.find((s: any) => s.name === 'own_list');
  assert.equal(own.status, 'private');
  assert.match(own.note, /private: Upfund can't read its VOUCHED\.td without Contents: read, which its GitHub App never asks for\. Paste the list instead\./);
  await setTrust({ pasted: '# pasted from the repo\nalice\n-mallory\n' }, 'notes');
  const alice = await check('alice', 'notes');
  assert.deepEqual([alice.ring, alice.path[0].kind], [1, 'pasted']);
  assert.equal((await check('mallory', 'notes')).badge, 'denounced · held');
  const p = (await agent('POST', '/v1/projects/notes/vouch', { handle: 'bob', action: 'vouch' })).result;
  assert.equal(p.basedOn, 'your pasted list');
  assert.match(p.note, /private/);
  const { REPOS } = { REPOS: (await import('../src/github/app')).PERMISSIONS };
  assert.ok(!('contents' in REPOS.needed), 'the App still asks for no Contents permission');
});

test('vouch.propose: the exact line, the diff and a commit for the agent; Upfund writes nothing to the repo', async () => {
  const from = gh.requests.length;
  const v = await agent('POST', '/v1/projects/kiln/vouch', { handle: '@carol', action: 'vouch' });
  assert.equal(v.status, 'done', JSON.stringify(v));
  assert.deepEqual([v.result.line, v.result.outcome, v.result.path, v.result.commit.message], ['carol', 'added', 'VOUCHED.td', 'Vouch for @carol']);
  assert.equal(v.result.diff, ['--- a/VOUCHED.td', '+++ b/VOUCHED.td', '@@ -2,4 +2,5 @@', ' ', ' alice', ' bob', '+carol', ' -mallory spammed twelve PRs', ''].join('\n'));
  assert.match(v.result.next, /manage-by-issue/);
  const d = await agent('POST', '/v1/projects/kiln/vouch', { handle: 'bob', action: 'denounce', reason: 'sold their account' });
  assert.deepEqual([d.result.line, d.result.replaces, d.result.outcome], ['-bob sold their account', 'bob', 'replaced']);
  assert.equal((await agent('POST', '/v1/projects/kiln/vouch', { handle: 'alice', action: 'vouch' })).result.outcome, 'unchanged');
  assert.equal((await agent('POST', '/v1/projects/kiln/vouch', { handle: 'not a login', action: 'vouch' })).error, 'invalid_input');
  assert.deepEqual(gh.requests.slice(from).filter((r) => r.method !== 'GET'), [], 'no write to GitHub at all');
});

test('agents: trust.check, trust.sources and trust.refresh run; changing the settings waits for one click', async () => {
  const src = (await agent('GET', '/v1/projects/kiln/trust')).result;
  assert.deepEqual(src.sources.map((s: any) => s.name), ['collaborators', 'own_list', 'merged_prs', 'maintained', 'named']);
  assert.equal(src.sources[0].status, 'read');
  assert.ok(src.sources[3].files.some((f: any) => f.by === 'alice' && f.repo === 'alice/tools' && f.status === 'found' && f.sha));
  assert.ok(src.counts.ring2 >= 3);
  const asked = await agent('POST', '/v1/projects/kiln/config/trust', { revision: await revision(), changes: { depth: 3 } });
  assert.equal(asked.status, 'approval_required');
  assert.equal(asked.approval!.tier, 'confirm');
  assert.match(asked.approval!.effect, /sets the depth to 3\. Trust never changes votes, money, merges or approvals\./);
  assert.equal((await agent('POST', '/v1/projects/kiln/trust/refresh', {})).status, 'done');
  assert.ok(Object.keys((await owner('GET', '/v1/projects/kiln/config')).result.config.trust).includes('depth'), 'revisioned with the rest of the config');
});

test('requests from GitHub: a trusted author’s rank first under "trusted"; votes, counts and money are the same with trust on or off', async () => {
  const a = await gh.act.openIssue(REPO, { title: 'Plugin hooks', body: 'Hooks for plugins.', labels: ['upfund'], user: 'alice', association: 'CONTRIBUTOR' });
  const s = await gh.act.openIssue(REPO, { title: 'Theme hooks', body: 'Hooks for themes.', labels: ['upfund'], user: 'someone-new', association: 'NONE' });
  await owner('POST', '/v1/github/sync', { project: 'kiln' });
  const { db } = await import('../src/db');
  const idOf = (n: number) => (db.prepare('SELECT feature_id FROM tracker_links WHERE number = ? AND repo = ?').get(n, REPO) as { feature_id: string }).feature_id;
  const search = async (sort: string) => (await agent('GET', `/v1/items?project=kiln&sort=${sort}&origin=github`)).result.items as any[];
  const trusted = await search('trusted');
  assert.equal(trusted[0].id, idOf(a.number), 'alice’s request first');
  assert.deepEqual(trusted[0].author, { untrusted: { text: 'alice', author: 'public' } });
  assert.equal(trusted[0].trust.badge, 'vouched · ring 1');
  const snapshot = async () => ({ votes: (await search('votes')).map((i) => [i.id, i.votes, i.interest, i.pledged_cents]), rows: db.prepare('SELECT COUNT(*) AS n FROM votes').get(), pledges: db.prepare('SELECT COUNT(*) AS n FROM pledges').get() });
  const on = await snapshot();
  await setTrust({ enabled: false });
  assert.equal((await search('votes')).find((i) => i.id === idOf(s.number))!.trust, null);
  assert.deepEqual(await snapshot(), on, 'trust off: the same votes, numbers and money');
  await setTrust({ enabled: true });
  // And by construction: the trust module reads nothing about votes, pledges or approvals.
  for (const f of readdirSync(new URL('../src/trust/', import.meta.url)))
    assert.doesNotMatch(readFileSync(new URL(`../src/trust/${f}`, import.meta.url), 'utf8'), /from '\.\.\/(votes|pledges|approvals|rails)/, `${f} imports nothing about votes or money`);
});

test('the fake GitHub serves vouch files as GitHub does: base64 with a blob sha and an ETag, 304 when unchanged, 404 for a private repo', async () => {
  const get = (path: string, etag?: string) => fetch(gh.origin + path, { headers: etag ? { 'if-none-match': etag } : {} });
  const r = await get('/repos/alice/tools/contents/VOUCHED.td');
  assert.equal(r.status, 200);
  const j = (await r.json()) as { content: string; encoding: string; sha: string; type: string };
  assert.equal(j.type, 'file');
  assert.equal(Buffer.from(j.content, 'base64').toString(), 'bob\ndan\n-harry impersonated a maintainer\n');
  assert.equal(r.headers.get('etag'), `"${j.sha}"`);
  const again = await get('/repos/alice/tools/contents/VOUCHED.td', r.headers.get('etag')!);
  assert.equal(again.status, 304);
  gh.putFile('octo-dev/private-notes', 'VOUCHED.td', 'secret\n');
  assert.equal((await get('/repos/octo-dev/private-notes/contents/VOUCHED.td')).status, 404);
  assert.equal((await get('/repos/helper/lib/contents/.github/VOUCHED.td')).status, 200);
  assert.equal((await get('/repos/helper/lib/contents/VOUCHED.td')).status, 404);
});
