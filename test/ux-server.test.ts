import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT, approve, createTestApp, PROJECT_SLUG, v1, type TestApp } from './helpers';

// The server side of the maintainer UI rework: an agent proposing a board, refusing a proposal
// whose target is gone at once, the front door, friendly pages for unknown addresses, and the
// public board's slim bar.
let ctx: TestApp;
before(async () => {
  ctx = await createTestApp();
});
after(() => ctx.close());

test('propose-time validation: a proposal about a project or item that does not exist is refused at once, never parked', async () => {
  const pending = async () => (await v1(ctx, 'GET', '/v1/approvals?status=pending')).result.approvals.length;
  const before = await pending();
  const noProject = await v1(ctx, 'POST', '/v1/projects/no-such-board/items', { title: 'Plugin system' });
  assert.equal(noProject.statusCode, 404);
  assert.equal(noProject.error, 'project_not_found');
  const noItem = await v1(ctx, 'POST', '/v1/items/00000000-no-such-item/promote', { title: 'x', summary: 'y' });
  assert.equal(noItem.statusCode, 404);
  assert.equal(noItem.error, 'feature_not_found');
  const noMoneyItem = await v1(ctx, 'POST', '/v1/items/00000000-no-such-item/accept', { goalUsd: 50 });
  assert.equal(noMoneyItem.statusCode, 404, 'money proposals too');
  const noConfig = await v1(ctx, 'POST', '/v1/projects/no-such-board/config/display', { revision: 1, changes: { scope: 'x' } });
  assert.equal(noConfig.statusCode, 404);
  assert.equal(await pending(), before, 'nothing was parked');
  // A real target still parks as before.
  const ok = await v1(ctx, 'POST', `/v1/projects/${PROJECT_SLUG}/items`, { title: 'Plugin system' });
  assert.equal(ok.statusCode, 202);
});

test('an agent proposes a new project (one-click confirm); the maintainer creates one directly', async () => {
  const asked = await v1(ctx, 'POST', '/v1/projects', { slug: 'agent-lib', name: 'Agent Lib', repoUrl: 'https://example.test/agent-lib' });
  assert.equal(asked.statusCode, 202);
  assert.equal(asked.approval!.tier, 'confirm');
  assert.match(asked.approval!.effect, /new public board "Agent Lib" at \/p\/agent-lib/);
  assert.equal((await ctx.app.inject({ method: 'GET', url: '/p/agent-lib' })).statusCode, 404);
  const done = await approve(ctx, asked.approval!.id);
  assert.equal(done.status, 'done');
  const page = await ctx.app.inject({ method: 'GET', url: '/p/agent-lib' });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /href="https:\/\/example.test\/agent-lib"[^>]*>Source</, 'the public bar links the repo');
  // A taken slug is refused when proposed, not after the click.
  assert.equal((await v1(ctx, 'POST', '/v1/projects', { slug: 'agent-lib', name: 'Again' })).statusCode, 409);
  // Only web links: a script URL never becomes a link on a public page.
  assert.equal((await v1(ctx, 'POST', '/v1/projects', { slug: 'evil', name: 'x', siteUrl: 'javascript:alert(1)' })).statusCode, 400);
  // The maintainer's own click runs at once.
  const own = await v1(ctx, 'POST', '/v1/projects', { slug: 'mine', name: 'Mine', siteUrl: 'https://mine.example.test' }, ctx.owner);
  assert.equal(own.statusCode, 200);
  assert.equal(own.result.project.site_url, 'https://mine.example.test');
  const list = (await v1(ctx, 'GET', '/v1/projects', undefined, AGENT)).result.projects.map((p: { slug: string }) => p.slug);
  assert.deepEqual(list.slice(-2), ['agent-lib', 'mine'], 'new projects go to the end of the roster');
});

test('the public board has a slim bar with the project name and no maintainer links', async () => {
  const page = await ctx.app.inject({ method: 'GET', url: `/p/${PROJECT_SLUG}` });
  assert.match(page.body, /class="upf-bar-name" href="\/p\/test-project">Test Project</);
  assert.doesNotMatch(page.body, /\/admin/, 'no maintainer links on a public page');
});

test('the front door: the maintainer goes to the dashboard, a visitor gets the public page', async () => {
  const mine = await ctx.app.inject({ method: 'GET', url: '/', headers: { cookie: ctx.owner.cookie } });
  assert.equal(mine.statusCode, 302);
  assert.equal(mine.headers.location, '/admin');

  const r = await ctx.app.inject({ method: 'GET', url: '/' });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /<h1>Pre-orders for features<\/h1>/);
  assert.match(r.body, /<a href="\/admin">Sign in<\/a>/, 'sign-in is one click away');
  assert.match(r.body, /<a href="\/p\/test-project">Test Project<\/a>/, 'the open boards are listed');
  assert.doesNotMatch(r.body, /<script/);
  assert.match(String(r.headers['content-security-policy']), /frame-ancestors 'none'/);

  const stale = await ctx.app.inject({ method: 'GET', url: '/', headers: { cookie: 'upfund_session=nope' } });
  assert.equal(stale.statusCode, 200, 'an expired session is a visitor');
});

test('the front page links the code only from an https UPFUND_SOURCE_URL', async () => {
  const at = async (v?: string) => {
    if (v === undefined) delete process.env.UPFUND_SOURCE_URL;
    else process.env.UPFUND_SOURCE_URL = v;
    return (await ctx.app.inject({ method: 'GET', url: '/' })).body;
  };
  try {
    for (const v of [undefined, '', 'javascript:alert(1)', 'http://code.example.test', 'https:']) assert.doesNotMatch(await at(v), /Get the code|Source code|Run your own/, String(v));
    assert.match(await at('https://code.example.test/upfund'), /href="https:\/\/code\.example\.test\/upfund" rel="noopener">Get the code</);
  } finally {
    delete process.env.UPFUND_SOURCE_URL;
  }
});

test('the front page is honest about pledges, and escapes names', async () => {
  const { frontPage } = await import('../src/render/pages');
  const page = (o: object) => frontPage({ base: 'https://x.test', boards: [], pledges: true, source: null, ...o });
  assert.doesNotMatch(page({}), /switched on|Open boards|See the boards/);
  assert.match(page({ pledges: false }), /Pledges aren’t switched on here yet/);
  const b = page({ boards: [{ slug: 'a', name: '<b>x</b>', tagline: '"><i>', features_count: 1 }] });
  assert.doesNotMatch(b, /<b>x|<i>/);
  assert.match(b, />1 idea</);
});

test('/tradenomics is off by default; on, it only explains: no forms, no inline code, examples labelled', async () => {
  const get = (url: string) => ctx.app.inject({ method: 'GET', url });
  assert.equal((await get('/tradenomics')).statusCode, 404);
  assert.doesNotMatch((await get('/')).body, /tradenomics/i);
  process.env.UPFUND_TRADENOMICS = '1';
  try {
    assert.match((await get('/')).body, /href="\/tradenomics"/);
    const r = await get('/tradenomics');
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /These are made-up examples/);
    assert.match(r.body, /Nobody can pledge or get paid here today/, 'no payment provider in this test');
    assert.match(r.body, /href="\/#boards"/);
    assert.doesNotMatch(r.body, /<form|<input|<button| style=|<script>/);
    for (const [, file] of r.body.matchAll(/(?:href|src)="(\/tradenomics\.(?:css|js))"/g)) assert.equal((await get(file)).statusCode, 200, file);
    assert.equal((await get('/instrument-sans.woff2')).headers['content-type'], 'font/woff2');
  } finally {
    delete process.env.UPFUND_TRADENOMICS;
  }
});

test('friendly 404s: pages get a page, the APIs keep JSON', async () => {
  const page = await ctx.app.inject({ method: 'GET', url: '/nowhere/<b>x</b>' });
  assert.equal(page.statusCode, 404);
  assert.match(String(page.headers['content-type']), /^text\/html/);
  assert.match(page.body, /404: not found/);
  assert.doesNotMatch(page.body, /<b>x<\/b>/, 'the address is shown as text');
  assert.match(String(page.headers['content-security-policy']), /script-src 'self'/);
  const board = await ctx.app.inject({ method: 'GET', url: '/p/no-such-board' });
  assert.equal(board.statusCode, 404);
  assert.match(board.body, /There is no board called &quot;no-such-board&quot;/);
  for (const url of ['/api/nope', '/v1/nope', '/v1/projects/no-such-board/board']) {
    const r = await ctx.app.inject({ method: 'GET', url });
    assert.equal(r.statusCode, 404, url);
    assert.match(String(r.headers['content-type']), /^application\/json/, url);
  }
  const post = await ctx.app.inject({ method: 'POST', url: '/nowhere', payload: {} });
  assert.equal(post.statusCode, 404);
  assert.match(String(post.headers['content-type']), /^application\/json/);
});

test('the approval page returns only to a same-origin /admin path', async () => {
  const { safeReturn } = await import('../public/return-path.js');
  const O = 'http://localhost:4999';
  assert.equal(safeReturn('/admin#/flowstate/inbox', O), '/admin#/flowstate/inbox');
  assert.equal(safeReturn('/admin', O), '/admin');
  assert.equal(safeReturn('/admin/approve', O), '/admin/approve');
  assert.equal(safeReturn('/admin?x=1#/a/board/b?t=roadmap', O), '/admin?x=1#/a/board/b?t=roadmap');
  for (const bad of [
    'https://evil.example/admin',
    '//evil.example/admin',
    '/\\evil.example/admin',
    'javascript:alert(1)',
    '/p/flowstate',
    '/administrator',
    '/admin/../p/flowstate',
    '/admin%0a',
    'admin',
    '',
    '/admin\u0000',
    'x'.repeat(600),
    null,
    42,
  ]) assert.equal(safeReturn(bad as never, O), null, String(bad));
});
