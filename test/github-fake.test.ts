import './temp-db'; // first
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeGitHub, type FakeGitHub } from '../src/dev/fake-github';
import { appJwt } from '../src/github/app';

// The fake GitHub enforces what Upfund must respect: the installation's accepted permissions, the
// secondary limit on content-creating requests, and an App's own writes marked as the App's. If
// the fake didn't, the tests built on it would prove nothing about those rules.
let gh: FakeGitHub;
const delivered: { event: string; body: string }[] = [];
before(async () => {
  gh = await startFakeGitHub({ deliver: async (d) => void delivered.push(d) });
});
after(async () => gh.close());

async function installedToken(perms: Record<string, string>, hook = true) {
  const code = gh.createApp({ name: `App ${Math.random()}`, default_permissions: perms, default_events: ['issues'], ...(hook ? { hook_attributes: { url: 'https://hooks.example.test/api/webhooks/github' } } : {}) });
  const conv = (await (await fetch(`${gh.origin}/app-manifests/${code}/conversions`, { method: 'POST' })).json()) as { id: number; pem: string; slug: string };
  const inst = gh.install(conv.id, ['kiln']);
  const tok = (await (await fetch(`${gh.origin}/app/installations/${inst.id}/access_tokens`, { method: 'POST', headers: { authorization: `Bearer ${appJwt(String(conv.id), conv.pem)}` } })).json()) as { token: string };
  return { token: tok.token as string, appId: conv.id as number, slug: conv.slug as string, installationId: inst.id };
}
const call = (token: string, method: string, path: string, body?: unknown) =>
  fetch(gh.origin + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

test('the installation’s accepted permissions are enforced; new ones wait until accepted', async () => {
  const a = await installedToken({ metadata: 'read' });
  assert.equal((await call(a.token, 'GET', '/repos/octo-dev/kiln/issues')).status, 403);
  gh.updateAppPermissions(a.appId, { metadata: 'read', issues: 'write' }, ['issues']);
  assert.equal((await call(a.token, 'GET', '/repos/octo-dev/kiln/issues')).status, 403, 'not until the account accepts');
  await gh.acceptPermissions(a.installationId);
  assert.ok(delivered.some((d) => d.event === 'installation' && JSON.parse(d.body).action === 'new_permissions_accepted'));
  const list = await call(a.token, 'GET', '/repos/octo-dev/kiln/issues?labels=upfund&state=all');
  assert.equal(list.status, 200);
  assert.ok(list.headers.get('x-ratelimit-remaining'), 'rate-limit headers on every answer');
  assert.equal(((await list.json()) as unknown[]).length, 2);
});

test('an App’s own writes are marked as the App’s, and GitHub sends the webhook', async () => {
  const a = await installedToken({ metadata: 'read', issues: 'write' });
  const made = (await (await call(a.token, 'POST', '/repos/octo-dev/kiln/issues', { title: 'From the App', body: 'x', labels: ['upfund'] })).json()) as { number: number; user: { login: string }; performed_via_github_app: { id: number } };
  assert.equal(made.user.login, `${a.slug}[bot]`);
  assert.equal(made.performed_via_github_app.id, a.appId);
  const hook = delivered.map((d) => JSON.parse(d.body)).find((p) => p.action === 'opened' && p.issue?.number === made.number);
  assert.equal(hook.sender.type, 'Bot');
});

test('the secondary limit: past 80 content-creating requests a minute, GitHub answers 403 with retry-after', async () => {
  const a = await installedToken({ metadata: 'read', issues: 'write' });
  let now = Date.parse('2026-10-03T00:00:00Z');
  gh.now = () => now;
  try {
    let limited: Response | null = null;
    for (let i = 0; i < 81 && !limited; i++) {
      const r = await call(a.token, 'POST', '/repos/octo-dev/kiln/issues/1/labels', { labels: ['x'] });
      if (r.status === 403) limited = r;
    }
    assert.ok(limited, 'limited');
    assert.equal(limited!.headers.get('retry-after'), '60');
    now += 61_000;
    assert.equal((await call(a.token, 'POST', '/repos/octo-dev/kiln/issues/1/labels', { labels: ['y'] })).status, 200, 'a minute later it takes writes again');
  } finally {
    gh.now = () => Date.now();
  }
});
