import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scrubEnv } from './helpers';
import { fakePasskey } from './passkey-fake';

// A fresh deployment with no UPFUND_BOOTSTRAP_TOKEN: the server makes up a one-time setup code,
// the first passkey claims it, and after that the code opens nothing.
const ORIGIN = 'http://localhost:4000';
const dir = mkdtempSync(join(tmpdir(), 'upfund-setup-'));
let app: Awaited<ReturnType<typeof import('../src/app').buildApp>>;
let issueSetupCode: typeof import('../src/approvals/passkey').issueSetupCode;

before(async () => {
  scrubEnv();
  delete process.env.UPFUND_BOOTSTRAP_TOKEN;
  process.env.UPFUND_TRIAGE_TOKEN = 'test-triage-token-0123456789';
  process.env.PUBLIC_URL = ORIGIN;
  process.env.RELAY_RANGES_URL = 'off';
  process.env.UPFUND_DB_PATH = join(dir, 'hub.sqlite');
  ({ issueSetupCode } = await import('../src/approvals/passkey'));
  const { buildApp } = await import('../src/app');
  app = await buildApp({ logger: false });
  await app.ready();
});
after(async () => {
  await app.close();
  // The module-level SQLite handle is still open; Windows will not delete an open file.
  try { (await import('../src/db')).db.close(); } catch { /* already closed */ }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const enrolWith = async (secret: string, key = fakePasskey(ORIGIN)) => {
  const headers = { authorization: `Bearer ${secret}` };
  const opts = await app.inject({ method: 'POST', url: '/api/admin/passkey/options', headers });
  if (opts.statusCode !== 200) return opts;
  return app.inject({ method: 'POST', url: '/api/admin/passkey', headers, payload: key.register(JSON.parse(opts.body)) });
};

test('no configured secret: nothing enrols until the server issues a setup code', async () => {
  assert.equal((await enrolWith('')).statusCode, 401);
  assert.equal((await enrolWith('GUESS-GUESS-GUESS-GUESS-GUESS-GUESS')).statusCode, 401);
});

test('a restart replaces the code: only the latest one works', async () => {
  const first = issueSetupCode();
  const second = issueSetupCode();
  assert.ok(first && second && first !== second);
  const stale = await enrolWith(first);
  assert.equal(stale.statusCode, 401);
  assert.equal(JSON.parse(stale.body).error, 'setup_code_wrong');
  // Typed by hand: lower case, spaces instead of dashes.
  const res = await enrolWith(second.toLowerCase().replace(/-/g, ' '));
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(JSON.parse(res.body).recovery_codes.length, 10);
});

test('once a passkey exists, the code opens nothing and no new code is issued', async () => {
  assert.equal(issueSetupCode(), null);
  assert.equal((await enrolWith('GUESS-GUESS-GUESS-GUESS-GUESS-GUESS')).statusCode, 403);
});
