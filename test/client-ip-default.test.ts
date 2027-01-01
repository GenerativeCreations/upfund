import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { body, createTestApp, sameNetwork, type TestApp } from './helpers';

// No CLIENT_IP_HEADER, no FLY_APP_NAME, no TRUST_PROXY — the plain `pnpm dev` configuration.
// Nothing but the TCP peer identifies a client; every spoofable header must be ignored.
let ctx: TestApp;
before(async () => {
  ctx = await createTestApp();
});
after(async () => {
  await ctx.close();
});

test('health reports no trusted client-IP header', async () => {
  const res = await ctx.app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(res.statusCode, 200);
  assert.equal(body<{ client_ip_header: string | null }>(res).client_ip_header, null);
});

test('a client-supplied fly-client-ip is ignored: same peer, different headers → one network', async () => {
  assert.equal(await sameNetwork(ctx, { ip: '10.0.0.1', headers: { 'fly-client-ip': '203.0.113.10' } }, { ip: '10.0.0.1', headers: { 'fly-client-ip': '203.0.113.11' } }), true);
});

test('TRUST_PROXY unset: x-forwarded-for does not change req.ip', async () => {
  assert.equal(await sameNetwork(ctx, { ip: '10.0.0.2', headers: { 'x-forwarded-for': '203.0.113.20' } }, { ip: '10.0.0.2', headers: { 'x-forwarded-for': '203.0.113.21' } }), true);
});

test('different peers are different networks', async () => {
  assert.equal(await sameNetwork(ctx, { ip: '10.0.0.3' }, { ip: '10.0.0.4' }), false);
});

test('rate limit is keyed by the peer, not by any header', async () => {
  const health = (headers: Record<string, string>) =>
    ctx.app.inject({ method: 'GET', url: '/api/health', remoteAddress: '10.0.0.9', headers });
  const first = await health({ 'fly-client-ip': '198.51.100.1' });
  const second = await health({ 'fly-client-ip': '198.51.100.2', 'x-forwarded-for': '198.51.100.3' });
  const r1 = Number(first.headers['x-ratelimit-remaining']);
  const r2 = Number(second.headers['x-ratelimit-remaining']);
  assert.equal(r2, r1 - 1);
});
