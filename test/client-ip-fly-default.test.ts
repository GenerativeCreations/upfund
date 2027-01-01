import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { body, createTestApp, sameNetwork, type TestApp } from './helpers';

// FLY_APP_NAME present (Fly sets it on every machine) and CLIENT_IP_HEADER unset: the app
// must default to Fly Proxy's `fly-client-ip` header without any further configuration.
let ctx: TestApp;
before(async () => {
  ctx = await createTestApp({ env: { FLY_APP_NAME: 'upfund' } });
});
after(async () => {
  await ctx.close();
});

test('health reports fly-client-ip as the trusted header', async () => {
  const res = await ctx.app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(body<{ client_ip_header: string | null }>(res).client_ip_header, 'fly-client-ip');
});

test('the vote guards key on fly-client-ip, not the (fly-proxy) peer', async () => {
  const fly = (ip: string) => ({ ip: '172.16.0.1', headers: { 'fly-client-ip': ip } });
  assert.equal(await sameNetwork(ctx, fly('203.0.113.1'), fly('203.0.113.2')), false);
  assert.equal(await sameNetwork(ctx, fly('203.0.113.1'), fly('203.0.113.1')), true);
});
