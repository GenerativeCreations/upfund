import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { createTestApp, type TestApp } from './helpers';

// The request log names no visitor (security M11): no address, from the connection or from any proxy
// header, on a normal request, a refused one, a limited one or a crash. What it says about the request
// itself (method, path without its query, status, time taken) stays.
let ctx: TestApp;
let app: FastifyInstance;
const lines: string[] = [];
const PEER = '198.51.100.77';
const FORWARDED = '203.0.113.99';

before(async () => {
  ctx = await createTestApp({ env: { TRUST_PROXY: 'true', CLIENT_IP_HEADER: 'fly-client-ip', RATE_LIMIT_MAX: '5' } });
  const stream = new PassThrough();
  stream.on('data', (d) => lines.push(...String(d).split('\n').filter(Boolean)));
  const { buildApp } = await import('../src/app');
  app = await buildApp({ logger: true, logStream: stream });
  app.get('/test-crash', async () => {
    throw new Error('it broke');
  });
  await app.ready();
});
after(async () => {
  await app.close();
  await ctx.close();
});

const headers = { 'fly-client-ip': FORWARDED, 'x-forwarded-for': FORWARDED, 'x-real-ip': FORWARDED };
const get = (url: string) => app.inject({ method: 'GET', url, headers, remoteAddress: PEER });

test('no visitor address reaches the request log, on any path; the rest of each line stays', async () => {
  assert.equal((await get('/api/health?token=secret')).statusCode, 200);
  assert.equal((await get('/test-crash')).statusCode, 500);
  const bad = await app.inject({ method: 'POST', url: `/api/features/${ctx.featureId}/pledge`, headers: { ...headers, 'content-type': 'application/json' }, payload: '{nope', remoteAddress: PEER });
  assert.equal(bad.statusCode, 400);
  let limited = 0;
  for (let n = 0; n < 6; n++) limited = (await get('/api/health')).statusCode;
  assert.equal(limited, 429, 'the rate limit still knows the address');

  const log = lines.map((l) => JSON.parse(l) as { msg: string; req?: Record<string, unknown>; res?: { statusCode: number }; responseTime?: number; err?: { message: string } });
  const incoming = log.filter((l) => l.msg === 'incoming request');
  assert.ok(incoming.length >= 9, `requests are still logged: ${incoming.length}`);
  assert.deepEqual(incoming[0].req, { method: 'GET', url: '/api/health' });
  assert.ok(log.some((l) => l.msg === 'request completed' && l.res?.statusCode === 200 && typeof l.responseTime === 'number'));
  assert.ok(log.some((l) => l.err?.message === 'it broke' && l.req?.url === '/test-crash'), 'an error still says which request it was');
  const all = lines.join('\n');
  for (const secret of [PEER, FORWARDED, 'token=secret']) assert.ok(!all.includes(secret), `${secret} is in the log`);
});
