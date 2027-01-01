import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { AGENT, approve, createTestApp, ORIGIN, type TestApp } from './helpers';
import { startFakeGitHub, type FakeGitHub } from '../src/dev/fake-github';

// Connect GitHub, part 1 (security M8, L3, L8): the manifest flow with a single-use state bound
// to the passkey session, the code exchanged server-side, the App's key and webhook secret sealed
// and never shown, the installation recorded only as GitHub's API describes it, verified and
// deduplicated webhooks, and a tick before a private repo goes on a public board.
let ctx: TestApp;
let gh: FakeGitHub;
let app: FastifyInstance;
const logs: string[] = [];
const bodies: string[] = [];
const SECRET = 'test-upfund-secret-0123456789-abcdefghijklmnop';

before(async () => {
  gh = await startFakeGitHub();
  ctx = await createTestApp({ env: { UPFUND_GITHUB_API: gh.origin, UPFUND_GITHUB_WEB: gh.origin, UPFUND_SECRET: SECRET } });
  // A second instance on the same database, logging, so the test can read every log line.
  const stream = new PassThrough();
  stream.on('data', (d) => logs.push(String(d)));
  const { buildApp } = await import('../src/app');
  app = await buildApp({ logger: true, logStream: stream });
  await app.ready();
});
after(async () => {
  await app.close();
  await ctx.close();
  await gh.close();
});

async function call(method: 'GET' | 'POST', url: string, payload?: object, headers: Record<string, string> = ctx.owner) {
  const res = await app.inject({ method, url, headers, payload: method === 'POST' ? (payload ?? {}) : undefined });
  bodies.push(res.body);
  return { code: res.statusCode, ...(JSON.parse(res.body || '{}') as { status: string; result?: any; error?: string; approval?: any; [k: string]: unknown }) };
}
const stateOf = (url: string) => new URL(url).searchParams.get('state')!;
let manifestAnswer: any;
let appId: number;
let installState: string;

test('only the maintainer, in their passkey session, can start or finish connecting', async () => {
  for (const [method, url] of [['POST', '/v1/github/manifest'], ['POST', '/v1/github/manifest/complete'], ['POST', '/v1/github/installation'], ['POST', '/v1/github/disconnect']] as const) {
    assert.equal((await call(method, url, {}, AGENT)).error, 'owner_only', `${url}: an agent can't`);
    assert.equal((await call(method, url, {}, {})).code, 401, `${url}: the public can't`);
  }
  // The agent's route: a link for the maintainer, carrying only an id.
  const link = await call('POST', '/v1/github/connect', { account: 'octo-dev', repo: 'kiln' }, AGENT);
  assert.equal(link.status, 'done');
  assert.match(link.result.url, /\/admin\/connect\/github\?request=[A-Za-z0-9_-]+$/);
  assert.equal((await call('POST', '/v1/github/connect', { account: 'not a login' }, AGENT)).error, 'not_github');
  // The page itself may post a form only to GitHub (the manifest flow), nowhere else.
  const page = await app.inject({ method: 'GET', url: '/admin/connect/github/callback?code=abc&state=def' });
  assert.match(String(page.headers['content-security-policy']), new RegExp(`form-action 'self' ${gh.origin.replace(/\./g, '\\.')};`));
  assert.equal(page.headers['referrer-policy'], 'no-referrer', 'the code never leaves in a Referer');
});

test('without UPFUND_SECRET there is no key to seal with, so connecting is refused', async () => {
  delete process.env.UPFUND_SECRET;
  try {
    assert.equal((await call('POST', '/v1/github/manifest', {})).error, 'secret_required');
    assert.equal((await call('GET', '/v1/github', undefined, AGENT)).result.canConnect.secret, false);
  } finally {
    process.env.UPFUND_SECRET = SECRET;
  }
});

test('the manifest: least permissions, no webhook GitHub cannot reach, a state in the address', async () => {
  const m = await call('POST', '/v1/github/manifest', { name: 'Upfund test' });
  assert.equal(m.status, 'done', JSON.stringify(m));
  manifestAnswer = m.result;
  assert.ok(m.result.action.startsWith(`${gh.origin}/settings/apps/new?state=`));
  const man = m.result.manifest;
  assert.deepEqual(man.default_permissions, { metadata: 'read', issues: 'write', pull_requests: 'read', checks: 'write' }, 'issues, pull requests (read) and checks; never contents');
  assert.equal(man.default_permissions.contents, undefined);
  assert.deepEqual(man.default_events, [], 'no events without a webhook address');
  assert.equal(man.public, false);
  assert.equal(man.redirect_url, `${ORIGIN}/admin/connect/github/callback`);
  assert.equal(man.setup_url, `${ORIGIN}/admin/connect/github/installed`);
  assert.equal(man.hook_attributes, undefined, 'localhost is not a webhook address GitHub can use');
  assert.equal(m.result.webhook.public, false);

  process.env.UPFUND_WEBHOOK_URL = 'https://tunnel.example.test';
  try {
    const t = await call('POST', '/v1/github/manifest', { account: 'octo-org' });
    assert.deepEqual(t.result.manifest.hook_attributes, { url: 'https://tunnel.example.test/api/webhooks/github', active: true });
    assert.deepEqual(t.result.manifest.default_events, ['issues', 'issue_comment', 'pull_request']);
    assert.ok(t.result.action.startsWith(`${gh.origin}/organizations/octo-org/settings/apps/new?state=`));
  } finally {
    delete process.env.UPFUND_WEBHOOK_URL;
  }
  assert.equal((await call('POST', '/v1/github/manifest', { account: '../evil' })).error, 'not_github');
});

test('a bad, foreign, reused or expired state is refused; nothing is exchanged', async () => {
  const code = gh.createApp(manifestAnswer.manifest);
  const good = stateOf(manifestAnswer.action);
  const [id] = good.split('.');
  const before = gh.requests.length;
  assert.equal((await call('POST', '/v1/github/manifest/complete', { code, state: 'x'.repeat(24) + '.' + 'y'.repeat(43) })).error, 'bad_state');
  assert.equal((await call('POST', '/v1/github/manifest/complete', { code, state: `${id}.${'A'.repeat(43)}` })).error, 'bad_state', 'a forged MAC');
  assert.equal((await call('POST', '/v1/github/manifest/complete', { code, state: 'nonsense' })).error, 'bad_state');
  // The same state from another passkey session (another browser) is not this session's.
  const opts = await app.inject({ method: 'POST', url: '/api/admin/session/options' });
  const other = await app.inject({ method: 'POST', url: '/api/admin/session', payload: ctx.passkey.assert(JSON.parse(opts.body)) });
  const otherOwner = { cookie: `upfund_session=${/upfund_session=([^;]+)/.exec(String(other.headers['set-cookie']))![1]}`, origin: ctx.owner.origin };
  assert.equal((await call('POST', '/v1/github/manifest/complete', { code, state: good }, otherOwner)).error, 'bad_state');
  // An expired one.
  const old = await call('POST', '/v1/github/manifest', {});
  const { db } = await import('../src/db');
  db.prepare('UPDATE github_states SET expires_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', stateOf(old.result.action).split('.')[0]);
  assert.equal((await call('POST', '/v1/github/manifest/complete', { code, state: stateOf(old.result.action) })).error, 'state_used_or_expired');
  assert.equal(gh.requests.length, before, 'no call to GitHub for any of them');
});

test('the code exchange stores the App sealed; the state and the code work once', async () => {
  const code = gh.createApp(manifestAnswer.manifest);
  const state = stateOf(manifestAnswer.action);
  const done = await call('POST', '/v1/github/manifest/complete', { code, state });
  assert.equal(done.status, 'done', JSON.stringify(done));
  appId = Number(done.result.app.id);
  const fakeApp = gh.apps.get(appId)!;
  assert.equal(done.result.app.owner, 'octo-dev');
  assert.ok(done.result.installUrl.startsWith(`${gh.origin}/apps/${fakeApp.slug}/installations/new?state=`));
  installState = stateOf(done.result.installUrl);
  const exchange = gh.requests.find((r) => r.path === `/app-manifests/${code}/conversions`)!;
  assert.equal(exchange.method, 'POST');
  assert.equal(exchange.headers['user-agent'], 'upfund');
  assert.equal(exchange.headers.authorization, undefined);

  const { db } = await import('../src/db');
  const row = db.prepare('SELECT secrets FROM github_app').get() as { secrets: string };
  assert.match(row.secrets, /^v1\./);
  const pemLine = fakeApp.pem.split('\n')[1];
  assert.ok(!row.secrets.includes(pemLine) && !row.secrets.includes(fakeApp.webhookSecret), 'sealed at rest');

  assert.equal((await call('POST', '/v1/github/manifest/complete', { code, state })).error, 'state_used_or_expired', 'the state works once');
  assert.equal((await call('POST', '/v1/github/manifest', {})).error, 'github_already_connected');
});

test('the installation is recorded as GitHub describes it to this App; the state is spent', async () => {
  const inst = gh.install(appId, ['kiln', 'private-notes']);
  assert.equal((await call('POST', '/v1/github/installation', { installationId: '999999' })).error, 'installation_not_found', 'not one of this App’s');
  const done = await call('POST', '/v1/github/installation', { installationId: String(inst.id), state: installState });
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.deepEqual({ repos: done.result.repos, privateRepos: done.result.privateRepos, account: done.result.installation.account }, { repos: 2, privateRepos: 1, account: 'octo-dev' });
  assert.deepEqual(done.result.warnings, []);
  assert.equal((await call('POST', '/v1/github/installation', { installationId: String(inst.id), state: installState })).error, 'state_used_or_expired');
  // GitHub's own "configure" page returns with no state: only the API's word is recorded.
  assert.equal((await call('POST', '/v1/github/installation', { installationId: String(inst.id) })).status, 'done');
  const jwtCalls = gh.requests.filter((r) => r.path.startsWith('/app/installations/'));
  assert.ok(jwtCalls.length >= 2 && jwtCalls.every((r) => /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(String(r.headers.authorization))), 'the App signs in with its JWT');

  const status = await call('GET', '/v1/github', undefined, AGENT);
  assert.equal(status.result.installed, true);
  assert.deepEqual({ repos: status.result.installation.repos, privateRepos: status.result.installation.privateRepos }, { repos: 2, privateRepos: 1 });
  assert.deepEqual(status.result.app.permissions, { metadata: 'read', issues: 'write', pull_requests: 'read', checks: 'write' });
  assert.equal(status.result.access.ok, true, 'the installation accepted what the App asks for');
});

test('installed repos include private ones, marked; importing one needs the explicit tick (L8)', async () => {
  const list = await call('GET', '/v1/github/repos', undefined, AGENT);
  assert.equal(list.status, 'done');
  const priv = list.result.repos.find((r: { name: string }) => r.name === 'private-notes');
  assert.equal(priv.private, true);
  assert.deepEqual(priv.description, { untrusted: { text: 'Private: not for a public board.', author: 'public' } });

  const input = { slug: 'private-notes', name: 'Private notes', repoUrl: 'https://github.com/octo-dev/private-notes' };
  const refused = await call('POST', '/v1/projects', input);
  assert.equal(refused.code, 409);
  assert.equal(refused.error, 'private_repo_needs_confirm');
  assert.equal((refused as Record<string, unknown>).repo, 'octo-dev/private-notes');
  assert.equal((await call('POST', '/v1/projects', input, AGENT)).error, 'private_repo_needs_confirm', 'the agent needs the tick too');
  const asked = await call('POST', '/v1/projects', { ...input, confirmPrivate: true }, AGENT);
  assert.equal(asked.code, 202);
  assert.match(asked.approval.effect, /octo-dev\/private-notes is a PRIVATE repo/);
  assert.equal((await approve(ctx, asked.approval.id)).status, 'done');
  // A public repo needs no tick.
  assert.equal((await call('POST', '/v1/projects', { slug: 'kiln', name: 'Kiln', repoUrl: 'https://github.com/octo-dev/kiln' })).status, 'done');
});

function hook(event: string, payload: object) {
  return gh.webhook(appId, event, payload);
}
const deliver = (h: { body: string; headers: Record<string, string> }) => app.inject({ method: 'POST', url: '/api/webhooks/github', headers: h.headers, payload: h.body });

test('webhooks: the signature is checked on the raw body; each delivery is applied once', async () => {
  const inst = [...gh.installations.values()][0];
  const added = hook('installation_repositories', { action: 'added', installation: { id: inst.id, app_id: appId, account: { login: 'octo-dev', type: 'User' } }, repositories_added: [{ name: 'new-lib', private: true }], repositories_removed: [] });
  const ok = await deliver(added);
  assert.equal(ok.statusCode, 200);
  assert.equal(JSON.parse(ok.body).result, 'repos_changed');
  assert.equal((await call('GET', '/v1/github', undefined, AGENT)).result.installation.privateRepos, 2);
  assert.equal(JSON.parse((await deliver(added)).body).duplicate, true, 'a redelivery is ignored');

  const tampered = { ...added, body: added.body.replace('new-lib', 'evil-lib'), headers: { ...added.headers, 'x-github-delivery': 'd-tampered' } };
  assert.equal((await deliver(tampered)).statusCode, 401);
  const unsigned = { ...added, headers: { ...added.headers, 'x-hub-signature-256': '', 'x-github-delivery': 'd-unsigned' } };
  assert.equal((await deliver(unsigned)).statusCode, 401);
  const wrongKey = { ...added, headers: { ...added.headers, 'x-hub-signature-256': 'sha256=' + '0'.repeat(64), 'x-github-delivery': 'd-wrong' } };
  assert.equal((await deliver(wrongKey)).statusCode, 401);

  const other = hook('issues', { action: 'closed', installation: { id: inst.id, app_id: appId }, issue: { number: 1 } });
  assert.equal(JSON.parse((await deliver(other)).body).result, 'ignored', 'part 1 acts on installation events only');

  const suspended = hook('installation', { action: 'suspend', installation: { id: inst.id, app_id: appId, account: { login: 'octo-dev', type: 'User' } } });
  assert.equal(JSON.parse((await deliver(suspended)).body).result, 'suspend');
  assert.equal((await call('GET', '/v1/github', undefined, AGENT)).result.installation.suspended, true);

  const removed = hook('installation', { action: 'deleted', installation: { id: inst.id, app_id: appId, account: { login: 'octo-dev', type: 'User' } } });
  assert.equal(JSON.parse((await deliver(removed)).body).result, 'installation_forgotten');
  assert.equal((await call('GET', '/v1/github', undefined, AGENT)).result.installed, false);
});

test('the App\'s private key and webhook secret never appear in an answer, a log line or a table', async () => {
  const fakeApp = gh.apps.get(appId)!;
  const secrets = [fakeApp.pem.split('\n')[1], fakeApp.pem.split('\n')[5], fakeApp.webhookSecret, fakeApp.clientSecret];
  for (const s of secrets) assert.ok(s && s.length >= 20, 'a real secret to look for');
  // Every read an agent or the owner can make.
  for (const [url, h] of [['/v1/github', AGENT], ['/v1/github', ctx.owner], ['/v1/ops', {}], ['/v1/openapi.json', {}], ['/v1/activity?limit=200', AGENT]] as const) await call('GET', url, undefined, h as Record<string, string>);
  const { db } = await import('../src/db');
  const tables = ['op_log', 'approvals', 'provider_events', 'cache', 'github_installations', 'github_states'].map((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all()));
  const haystack = [...bodies, ...logs, ...tables].join('\n');
  assert.ok(logs.length > 5, 'the log was captured');
  for (const s of secrets) assert.ok(!haystack.includes(s), `a secret leaked (${s.slice(0, 6)}…)`);
  assert.ok(!/\?code=|state=[A-Za-z0-9_-]{24}\./.test(logs.join('\n')), 'no code or state in the request log');
});

test('disconnect forgets the App and its keys; its webhooks stop being accepted', async () => {
  const d = await call('POST', '/v1/github/disconnect', {});
  assert.equal(d.status, 'done');
  assert.equal(d.result.deleteOnGitHub, `${gh.origin}/settings/apps/${gh.apps.get(appId)!.slug}`);
  const s = await call('GET', '/v1/github', undefined, AGENT);
  assert.equal(s.result.connected, false);
  const { db } = await import('../src/db');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM github_app').get()!.n, 0);
  assert.equal((await deliver(hook('ping', { zen: 'hi' }))).statusCode, 404);
  assert.equal((await call('POST', '/v1/github/disconnect', {})).error, 'github_not_connected');
});

test('an App made on a different account than the one chosen is refused and not saved (M8)', async () => {
  const m = await call('POST', '/v1/github/manifest', { account: 'octo-org' });
  const code = gh.createApp(m.result.manifest, 'octo-dev'); // GitHub made it somewhere else
  const r = await call('POST', '/v1/github/manifest/complete', { code, state: stateOf(m.result.action) });
  assert.equal(r.error, 'github_owner_mismatch');
  assert.equal((await call('GET', '/v1/github', undefined, AGENT)).result.connected, false);
});
