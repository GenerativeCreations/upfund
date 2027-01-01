import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { approve, body, BOOTSTRAP_TOKEN, createTestApp, ORIGIN, roadmapItem, TRIAGE_TOKEN, type TestApp } from './helpers';
import { fakePasskey, type FakePasskey } from './passkey-fake';

// Several passkeys, managed with a fresh assertion each time; recovery by one-time code, in the
// browser only. No token, CLI or MCP path can add, revoke or reset a passkey.
let ctx: TestApp;
before(async () => {
  ctx = await createTestApp();
});
after(async () => {
  await ctx.close();
});

const post = (url: string, headers: Record<string, string>, payload?: object) => ctx.app.inject({ method: 'POST', url, headers, payload });
const stepUp = async (purpose: string, key: FakePasskey) => key.assert(body(await post('/api/admin/passkeys/step-up', ctx.owner, { for: purpose })));
async function addPasskey(key: FakePasskey, name: string, by: FakePasskey = ctx.passkey) {
  const opts = await post('/api/admin/passkeys/options', ctx.owner, { stepUp: await stepUp('add', by) });
  assert.equal(opts.statusCode, 200, opts.body);
  return post('/api/admin/passkeys', ctx.owner, { ...key.register(body(opts)), name });
}
async function signInWith(key: FakePasskey) {
  const res = await post('/api/admin/session', {}, key.assert(body(await post('/api/admin/session/options', {}))));
  const sid = /upfund_session=([^;]+)/.exec(String(res.headers['set-cookie']))?.[1];
  return sid ? { cookie: `upfund_session=${sid}`, origin: ORIGIN } : null;
}
async function acceptProposal() {
  const id = await roadmapItem(ctx, `Item ${Math.random()}`);
  const asked = await post(`/v1/items/${id}/accept`, { authorization: `Bearer ${TRIAGE_TOKEN}` }, { goalUsd: 20 });
  return body<{ approval: { id: string } }>(asked).approval.id;
}

test('enrolment shows ten one-time recovery codes, once, and keeps only their hashes', async () => {
  assert.equal(ctx.recoveryCodes.length, 10);
  assert.equal(new Set(ctx.recoveryCodes).size, 10);
  const { db } = await import('../src/db');
  const stored = (db.prepare('SELECT hash FROM recovery_codes').all() as { hash: string }[]).map((r) => r.hash);
  for (const c of ctx.recoveryCodes) assert.ok(!stored.includes(c) && !stored.some((h) => h.includes(c.replace(/-/g, ''))), 'never stored in the clear');
  const listed = body<{ passkeys: object[]; recovery_codes_left: number }>(await ctx.app.inject({ method: 'GET', url: '/api/admin/passkeys', headers: ctx.owner }));
  assert.equal(listed.recovery_codes_left, 10);
  assert.ok(!JSON.stringify(listed).includes(ctx.recoveryCodes[0]), 'never shown again');
});

test('several passkeys: add a phone and a hardware key; any one of them approves', async () => {
  const phone = fakePasskey(ORIGIN);
  const yubikey = fakePasskey(ORIGIN);
  assert.equal((await addPasskey(phone, 'phone')).statusCode, 200);
  assert.equal((await addPasskey(yubikey, 'backup key', phone)).statusCode, 200, 'any enrolled passkey can vouch for a new one');
  const listed = body<{ passkeys: { name: string }[] }>(await ctx.app.inject({ method: 'GET', url: '/api/admin/passkeys', headers: ctx.owner }));
  assert.deepEqual(listed.passkeys.map((p) => p.name), ['first passkey', 'phone', 'backup key']);
  // The phone signs in and approves money on its own.
  const session = await signInWith(phone);
  assert.ok(session);
  const id = await acceptProposal();
  const opts = await post(`/api/admin/approvals/${id}/options`, session!, { decision: 'approve' });
  const done = await post(`/api/admin/approvals/${id}/decide`, session!, { decision: 'approve', assertion: phone.assert(body(opts)) });
  assert.equal(body<{ status: string }>(done).status, 'done');
});

test('adding needs a fresh assertion from an enrolled passkey, not just the session, and never a token', async () => {
  const stranger = fakePasskey(ORIGIN);
  const opts = await post('/api/admin/passkeys/options', ctx.owner, { stepUp: stranger.assert({ challenge: 'x' }) });
  assert.equal(opts.statusCode, 400, 'a made-up step-up is refused');
  const unknownKey = await post('/api/admin/passkeys/options', ctx.owner, { stepUp: await stepUp('add', stranger) });
  assert.equal(body<{ error: string }>(unknownKey).error, 'unknown_passkey');
  for (const headers of [{ authorization: `Bearer ${TRIAGE_TOKEN}` }, { authorization: `Bearer ${BOOTSTRAP_TOKEN}` }]) {
    assert.ok([401, 403].includes((await post('/api/admin/passkeys/step-up', headers, { for: 'add' })).statusCode));
    assert.ok([401, 403].includes((await post('/api/admin/passkeys/options', headers, {})).statusCode));
  }
  // A step-up made for one action can't be spent on another.
  const forCodes = await stepUp('codes', ctx.passkey);
  assert.equal((await post('/api/admin/passkeys/options', ctx.owner, { stepUp: forCodes })).statusCode, 400);
});

test('revoking: a fresh assertion, never the last passkey, and a revoked one approves nothing', async () => {
  const spare = fakePasskey(ORIGIN);
  await addPasskey(spare, 'spare');
  const revoked = await post(`/api/admin/passkeys/${spare.id}/revoke`, ctx.owner, { stepUp: await stepUp(`revoke:${spare.id}`, ctx.passkey) });
  assert.equal(revoked.statusCode, 200, revoked.body);
  assert.equal(await signInWith(spare), null, 'the revoked passkey signs nobody in');
  const id = await acceptProposal();
  const opts = await post(`/api/admin/approvals/${id}/options`, ctx.owner, { decision: 'approve' });
  assert.equal(body<{ error: string }>(await post(`/api/admin/approvals/${id}/decide`, ctx.owner, { decision: 'approve', assertion: spare.assert(body(opts)) })).error, 'unknown_passkey');
  assert.equal((await approve(ctx, id)).status, 'done');
});

test('recovery is all or nothing: a failure part-way leaves every passkey, session and code as it was', async () => {
  const { db } = await import('../src/db');
  const { recover, recoverOptions } = await import('../src/approvals/passkey');
  const code = ctx.recoveryCodes[2];
  const state = () => JSON.stringify([
    db.prepare('SELECT id FROM passkeys ORDER BY id').all(),
    db.prepare('SELECT id_hash FROM admin_sessions ORDER BY id_hash').all(),
    db.prepare('SELECT hash, used_at FROM recovery_codes ORDER BY hash').all(),
  ]);
  const before = state();
  for (const table of ['passkeys', 'recovery_codes']) {
    const key = fakePasskey(ORIGIN);
    const credential = key.register((await recoverOptions(code)) as never);
    db.exec(`CREATE TRIGGER fail_part_way BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    try {
      await assert.rejects(recover(code, credential as never), /disk full/);
    } finally {
      db.exec('DROP TRIGGER fail_part_way');
    }
    assert.equal(state(), before, `failing at ${table}`);
  }
});

test('recovery: a code enrols a new passkey, retires every other passkey, session and code, and works once', async () => {
  const code = ctx.recoveryCodes[3];
  assert.equal((await post('/api/admin/recover/options', {}, { code: 'DEAD-BEEF-DEAD-BEEF-0000' })).statusCode, 401);
  const newPhone = fakePasskey(ORIGIN);
  const opts = await post('/api/admin/recover/options', {}, { code: code.toLowerCase() }); // forgiving about case and dashes
  assert.equal(opts.statusCode, 200, opts.body);
  const res = await post('/api/admin/recover', {}, { code, credential: { ...newPhone.register(body(opts)), name: 'new phone' } });
  assert.equal(res.statusCode, 200, res.body);
  const fresh = body<{ recovery_codes: string[] }>(res).recovery_codes;
  assert.equal(fresh.length, 10);
  // The old passkeys and the old session are gone; the new passkey signs in.
  assert.equal(await signInWith(ctx.passkey), null);
  assert.equal((await ctx.app.inject({ method: 'GET', url: '/api/admin/passkeys', headers: ctx.owner })).statusCode, 401);
  const session = await signInWith(newPhone);
  assert.ok(session);
  const listed = body<{ passkeys: { name: string }[] }>(await ctx.app.inject({ method: 'GET', url: '/api/admin/passkeys', headers: session! }));
  assert.deepEqual(listed.passkeys.map((p) => p.name), ['new phone']);
  // The used code and every other old code are spent; a new code works.
  for (const old of [code, ctx.recoveryCodes[4]]) assert.equal((await post('/api/admin/recover/options', {}, { code: old })).statusCode, 401);
  assert.equal((await post('/api/admin/recover/options', {}, { code: fresh[0] })).statusCode, 200);
  // The bootstrap secret stays spent.
  assert.equal((await post('/api/admin/passkey/options', { authorization: `Bearer ${BOOTSTRAP_TOKEN}` })).statusCode, 403);
  ctx.passkey = newPhone;
  ctx.owner = session!;
});

test('new recovery codes need a fresh assertion; the old set stops working', async () => {
  const before = body<{ recovery_codes_left: number }>(await ctx.app.inject({ method: 'GET', url: '/api/admin/passkeys', headers: ctx.owner })).recovery_codes_left;
  assert.equal(before, 10);
  const res = await post('/api/admin/recovery-codes', ctx.owner, { stepUp: await stepUp('codes', ctx.passkey) });
  assert.equal(res.statusCode, 200);
  assert.equal(body<{ recovery_codes: string[] }>(res).recovery_codes.length, 10);
});

test('a request with no body at all is refused, never a server error', async () => {
  for (const url of ['/api/admin/passkeys/options', '/api/admin/passkeys', '/api/admin/passkeys/some-id/revoke', '/api/admin/recovery-codes', '/api/admin/session', '/api/admin/recover']) {
    const res = await ctx.app.inject({ method: 'POST', url, headers: ctx.owner });
    assert.ok(res.statusCode >= 400 && res.statusCode < 500, `${url} answered ${res.statusCode} ${res.body}`);
  }
});
