import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { body, createTestApp, sameNetwork, type TestApp } from './helpers';

// CLIENT_IP_HEADER set: the named header is the client's network for rate limiting and for the
// vote guards. RATE_LIMIT_MAX=3 keeps the global bucket small enough to exhaust; the vote and
// submit routes have their own per-route caps, so the vote probes below aren't affected.
let ctx: TestApp;
before(async () => {
  ctx = await createTestApp({ env: { CLIENT_IP_HEADER: 'fly-client-ip', RATE_LIMIT_MAX: '3' } });
});
after(async () => {
  await ctx.close();
});

const fly = (ip: string, value: string) => ({ ip, headers: { 'fly-client-ip': value } });

test('health reports the trusted client-IP header', async () => {
  const res = await ctx.app.inject({ method: 'GET', url: '/api/health', remoteAddress: '10.9.9.9' });
  assert.equal(res.statusCode, 200);
  assert.equal(body<{ client_ip_header: string | null }>(res).client_ip_header, 'fly-client-ip');
});

test('the guards key on the header: different header values from the same peer are different networks', async () => {
  assert.equal(await sameNetwork(ctx, fly('10.0.0.1', '203.0.113.10'), fly('10.0.0.1', '203.0.113.11')), false);
});

test('the same header value from two peers is one network (IPv6 by its /64)', async () => {
  assert.equal(await sameNetwork(ctx, fly('10.0.0.1', '2001:db8::1'), fly('10.0.0.2', '2001:db8::1')), true);
  assert.equal(await sameNetwork(ctx, fly('10.0.0.1', '2001:db8:0:1::1'), fly('10.0.0.2', '2001:db8:0:1::ffff')), true);
  assert.equal(await sameNetwork(ctx, fly('10.0.0.1', '2001:db8:0:1::1'), fly('10.0.0.2', '2001:db8:0:2::1')), false);
});

test('a comma-separated header uses its first entry', async () => {
  assert.equal(await sameNetwork(ctx, fly('10.0.0.1', '203.0.113.20, 203.0.113.21'), fly('10.0.0.1', ' 203.0.113.20 ')), true);
});

test('a non-IP header value falls back to req.ip', async () => {
  // Same peer, two garbage values → the same network (req.ip).
  assert.equal(await sameNetwork(ctx, fly('10.0.0.50', 'not-an-ip'), fly('10.0.0.50', 'still-not-an-ip')), true);
  // A different peer with garbage is a different network; an empty header counts as absent.
  assert.equal(await sameNetwork(ctx, fly('10.0.0.50', 'not-an-ip'), fly('10.0.0.51', '203.0.113.999')), false);
  assert.equal(await sameNetwork(ctx, fly('10.0.0.51', '203.0.113.999'), fly('10.0.0.51', '')), true);
});

test('rate limit is keyed by the header: 4th request 429s, a different header is a fresh bucket', async () => {
  const health = (ip: string) =>
    ctx.app.inject({
      method: 'GET',
      url: '/api/health',
      remoteAddress: '10.0.0.1',
      headers: { 'fly-client-ip': ip },
    });

  const remaining: string[] = [];
  for (let i = 0; i < 3; i++) {
    const res = await health('198.51.100.1');
    assert.equal(res.statusCode, 200, `request ${i + 1}`);
    remaining.push(String(res.headers['x-ratelimit-remaining']));
  }
  assert.deepEqual(remaining, ['2', '1', '0']);

  const fourth = await health('198.51.100.1');
  assert.equal(fourth.statusCode, 429);

  const other = await health('198.51.100.2');
  assert.equal(other.statusCode, 200);
  assert.equal(String(other.headers['x-ratelimit-remaining']), '2');
});
