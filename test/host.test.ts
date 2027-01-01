import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostDefaults, hostProblems } from '../src/host';

const railway = { RAILWAY_PROJECT_ID: 'p', RAILWAY_PUBLIC_DOMAIN: 'x.up.railway.app', RAILWAY_VOLUME_MOUNT_PATH: '/app/data' };

test('Railway says where this is, where to keep the database and whose address a request has', () => {
  assert.deepEqual(hostDefaults(railway), { PUBLIC_URL: 'https://x.up.railway.app', CLIENT_IP_HEADER: 'x-real-ip', UPFUND_DB_PATH: '/app/data/hub.sqlite' });
});
test('what is set by hand wins', () => {
  assert.deepEqual(hostDefaults({ ...railway, PUBLIC_URL: 'https://upfund.dev', CLIENT_IP_HEADER: 'x-real-ip', UPFUND_DB_PATH: '/app/data/a.sqlite' }), {});
});
test('Fly gives the address; nowhere else is anything assumed, and a stray Railway name means nothing', () => {
  assert.deepEqual(hostDefaults({ FLY_APP_NAME: 'mine' }), { PUBLIC_URL: 'https://mine.fly.dev' });
  assert.deepEqual(hostDefaults({ RAILWAY_PUBLIC_DOMAIN: 'x.example' }), {});
});
test('Railway with no volume or no address says what to click', () => {
  assert.deepEqual(hostProblems({ ...railway, PUBLIC_URL: 'https://x.up.railway.app' }), []);
  const p = hostProblems({ RAILWAY_PROJECT_ID: 'p' });
  assert.match(p[0], /Attach Volume/);
  assert.match(p[1], /Generate Domain/);
  assert.deepEqual(hostProblems({}), []);
});
