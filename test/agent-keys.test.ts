import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT, body, createTestApp, newRequest, PROJECT_SLUG, roadmapItem, v1, type TestApp } from './helpers';

// Agent keys: made by the maintainer with a passkey, taken back at once, and what one may do alone
// (boards and unpriced items) through /v1 and the deployment's own MCP endpoint.
let ctx: TestApp;
let key = '';
before(async () => {
  ctx = await createTestApp();
  key = (await make('Claude')).key;
});
after(() => ctx.close());

const post = (url: string, headers: Record<string, string>, payload: object = {}) => ctx.app.inject({ method: 'POST', url, headers, payload });
const touch = async (purpose = 'agent-key') => ctx.passkey.assert(body(await post('/api/admin/passkeys/step-up', ctx.owner, { for: purpose })));
const make = async (name: string) => body<{ key: string; id: string; keys: { id: string; name: string }[] }>(await post('/api/admin/agent-keys', ctx.owner, { name, stepUp: await touch() }));
const bearer = (k = key) => ({ authorization: `Bearer ${k}` });
const rpc = (method: string, params: object = {}, headers: Record<string, string> = bearer(), url = '/mcp') => post(url, headers, { jsonrpc: '2.0', id: 1, method, params });
const call = async (name: string, args: object, headers = bearer(), url = '/mcp') => body<any>(await rpc('tools/call', { name, arguments: args }, headers, url)).result;

test('a key is made only with a session and a fresh touch for this purpose, and is stored as a hash', async () => {
  assert.equal((await post('/api/admin/agent-keys', ctx.owner, { name: 'x' })).statusCode, 400, 'no touch');
  assert.ok((await post('/api/admin/agent-keys', ctx.owner, { name: 'x', stepUp: await touch('codes') })).statusCode >= 400, 'a touch for something else');
  for (const h of [{}, AGENT, bearer()]) for (const url of ['/api/admin/agent-keys', '/api/admin/agent-keys/x/revoke']) assert.ok([401, 403].includes((await post(url, h)).statusCode), 'a token manages no keys');
  assert.match(key, /^upf_agent_[\w-]{43}$/);
  const { db } = await import('../src/db');
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM agent_keys').all()).includes(key));
  assert.ok(!(await ctx.app.inject({ url: '/api/admin/agent-keys', headers: ctx.owner })).body.includes(key));
});

test('with a key, boards and unpriced items are added and edited at once, and the log says who', async () => {
  const made = await call('projects_create', { slug: 'by-key', name: 'By key', tagline: 'One line.' });
  assert.equal(made.structuredContent.status, 'done', JSON.stringify(made));
  const item = (await call('items_create', { project: 'by-key', title: 'Dark mode' })).structuredContent.result.item;
  assert.equal((await call('items_update', { id: item.id, title: 'Darker mode' })).structuredContent.status, 'done');
  assert.equal((await call('projects_update', { project: 'by-key', name: 'Renamed' })).structuredContent.status, 'done');
  assert.match((await ctx.app.inject({ url: '/p/by-key' })).body, /Renamed[\s\S]*Darker mode/);
  assert.equal((await call('items_hide', { id: item.id })).structuredContent.status, 'done', 'and taken off again');
  const log = (await v1(ctx, 'GET', '/v1/activity', undefined, ctx.owner)).result;
  assert.match(JSON.stringify(log), /agent key \\"Claude\\" \(…/);
});

test('links, archiving, strangers’ words and money still wait, and the triage token gained nothing', async () => {
  const waits = async (name: string, args: object, tier: string, url = '/mcp') => {
    const r = (await call(name, args, bearer(), url)).structuredContent;
    assert.equal(r.status, 'approval_required', `${name}: ${JSON.stringify(r)}`);
    assert.equal(r.approval.tier, tier, name);
  };
  const request = await newRequest(ctx, 'A stranger asks');
  const item = await roadmapItem(ctx, 'Priced later', 'x');
  await waits('projects_update', { project: PROJECT_SLUG, siteUrl: 'https://elsewhere.example.test' }, 'confirm');
  await waits('projects_update', { project: PROJECT_SLUG, name: 'N', siteUrl: null }, 'confirm');
  await waits('projects_create', { slug: 'private-one', name: 'P', confirmPrivate: true }, 'confirm');
  await waits('projects_archive', { project: PROJECT_SLUG }, 'confirm');
  await waits('items_promote', { id: request, title: 'T', summary: 'S' }, 'confirm');
  await waits('items_decline', { id: item }, 'passkey', '/mcp?tools=all');
  const asToken = await call('projects_create', { slug: 'by-token', name: 'T' }, AGENT as never);
  assert.equal(asToken.structuredContent.status, 'approval_required');
});

test('no money, passkey or owner operation can ever run on a key', async () => {
  const { allOps } = await import('../src/registry/catalog');
  const { keyCanRun } = await import('../src/registry/op');
  assert.deepEqual(allOps().filter(keyCanRun).map((o) => o.name).sort(), ['items.create', 'items.update', 'projects.create', 'projects.restore', 'projects.update']);
  for (const o of allOps()) if (o.keyRuns) assert.ok(keyCanRun(o), `${o.name} says keyRuns but may not`);
  for (const o of allOps().filter((x) => x.scope === 'money' || x.approval === 'passkey')) assert.equal(keyCanRun({ ...o, keyRuns: () => true }), false, o.name);
});

test('the MCP endpoint takes a token only, and speaks the protocol', async () => {
  for (const h of [{}, ctx.owner, bearer('upf_agent_nope'), { ...bearer(), ...ctx.owner }]) assert.equal((await rpc('tools/list', {}, h as never)).statusCode, 401, 'never the maintainer’s session');
  const hello = body<any>(await rpc('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.equal(hello.protocolVersion, '2025-06-18');
  assert.equal((await post('/mcp', bearer(), { jsonrpc: '2.0', method: 'notifications/initialized' })).statusCode, 202);
  assert.equal((await ctx.app.inject({ url: '/mcp', headers: bearer() })).statusCode, 405);
  assert.equal((await post('/mcp', bearer(), [] as never)).statusCode, 400);
  const names = body<any>(await rpc('tools/list')).result.tools.map((t: { name: string }) => t.name);
  for (const n of ['projects_list', 'projects_create', 'items_create', 'items_list', 'context_get']) assert.ok(names.includes(n), n);
  assert.ok(!names.includes('items_ship') && names.length < 30, String(names.length));
  assert.ok(body<any>(await rpc('tools/list', {}, bearer(), '/mcp?tools=all')).result.tools.some((t: { name: string }) => t.name === 'items_ship'));
  assert.equal(body<any>(await rpc('tools/call', { name: 'payments_connectStripe', arguments: {} }, bearer(), '/mcp?tools=all')).error.code, -32602, 'owner-only ops aren’t tools');
  const bad = await call('items_create', { project: 'nope', title: 'x' });
  assert.equal(bad.isError, true);
});

test('past the daily limit, changes wait', async () => {
  const k = await make('Busy');
  const { logOp } = await import('../src/registry/store');
  const { KEY_DAILY } = await import('../src/registry/invoke');
  const { keyFor } = await import('../src/approvals/agent-keys');
  for (let i = 0; i < KEY_DAILY; i++) logOp({ op: 'items.create', actor: keyFor(k.key)!.actor, client: 'mcp', outcome: 'done' });
  assert.equal((await call('items_create', { project: PROJECT_SLUG, title: 'One more' }, bearer(k.key))).structuredContent.status, 'approval_required');
});

test('a key stops working the moment it is taken back, and recovery takes back every key', async () => {
  const k = await make('Short-lived');
  assert.equal((await rpc('ping', {}, bearer(k.key))).statusCode, 200);
  assert.equal((await post(`/api/admin/agent-keys/${k.id}/revoke`, ctx.owner)).statusCode, 200);
  assert.equal((await rpc('ping', {}, bearer(k.key))).statusCode, 401);
  assert.equal((await ctx.app.inject({ url: '/v1/whoami', headers: bearer(k.key) })).json().principal, 'public');
  assert.equal((await post(`/api/admin/agent-keys/${k.id}/revoke`, ctx.owner)).statusCode, 404);

  const code = ctx.recoveryCodes[0];
  const options = body(await post('/api/admin/recover/options', {}, { code }));
  const done = await post('/api/admin/recover', {}, { code, credential: ctx.passkey.register(options as never) });
  assert.equal(done.statusCode, 200, done.body);
  assert.equal((await rpc('ping')).statusCode, 401);
});
