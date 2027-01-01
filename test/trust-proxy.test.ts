import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { body, createTestApp, sameNetwork, type TestApp } from './helpers';
import { parseTrustProxy } from '../src/lib/client-ip';

// TRUST_PROXY=true with no CLIENT_IP_HEADER: req.ip comes from X-Forwarded-For (Fastify's
// trustProxy), and that flows through clientIp()'s req.ip fallback. fly-client-ip is still
// ignored because no header is configured.
let ctx: TestApp;
before(async () => {
  ctx = await createTestApp({ env: { TRUST_PROXY: 'true' } });
});
after(async () => {
  await ctx.close();
});

test('TRUST_PROXY=true: x-forwarded-for changes req.ip, and so the network', async () => {
  const xff = (ip: string, value: string) => ({ ip, headers: { 'x-forwarded-for': value } });
  assert.equal(await sameNetwork(ctx, xff('10.0.0.1', '203.0.113.20'), xff('10.0.0.1', '203.0.113.21')), false);
  assert.equal(await sameNetwork(ctx, xff('10.0.0.1', '203.0.113.20'), xff('10.0.0.2', '203.0.113.20')), true);
});

test('TRUST_PROXY=true does not make fly-client-ip trusted', async () => {
  const health = await ctx.app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(body<{ client_ip_header: string | null }>(health).client_ip_header, null);
  const fly = (value: string) => ({ ip: '10.0.0.5', headers: { 'fly-client-ip': value } });
  assert.equal(await sameNetwork(ctx, fly('203.0.113.30'), fly('203.0.113.31')), true);
});

test('parseTrustProxy maps the env string onto the Fastify option', () => {
  assert.equal(parseTrustProxy(undefined), undefined);
  assert.equal(parseTrustProxy(''), undefined);
  assert.equal(parseTrustProxy('  '), undefined);
  assert.equal(parseTrustProxy('false'), undefined);
  assert.equal(parseTrustProxy('true'), true);
  assert.equal(parseTrustProxy(' TRUE '), true);
  assert.throws(() => parseTrustProxy('1'), /TRUST_PROXY can't be a number/);
  assert.equal(parseTrustProxy('10.0.0.0/8, loopback'), '10.0.0.0/8, loopback');
  assert.equal(parseTrustProxy('127.0.0.1'), '127.0.0.1');
});
