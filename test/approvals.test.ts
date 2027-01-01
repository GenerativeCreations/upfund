import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { approve, attachFakeStripe, body, BOOTSTRAP_TOKEN, createTestApp, ORIGIN, PROJECT_SLUG, roadmapItem as newRoadmapItem, TRIAGE_TOKEN, v1, type TestApp } from './helpers';
import { fakePasskey } from './passkey-fake';
import type { FakeStripe } from '../src/dev/fake-stripe';

// Security C1 and H3: money moves only after the maintainer approves the exact operation with a
// passkey, in /admin. No token can approve anything; the agent can only ask.
let ctx: TestApp;
let fake: FakeStripe;
before(async () => {
  ctx = await createTestApp({ funding: { shipUndoMinutes: 60 } });
  fake = await attachFakeStripe(ctx);
});
after(async () => {
  await fake.close();
  await ctx.close();
});

const agent = { authorization: `Bearer ${TRIAGE_TOKEN}` };
const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, headers: Record<string, string>, payload?: object) => ctx.app.inject({ method, url, headers, payload });
/** The agent asks through /v1; the answer is an approval waiting for the maintainer. */
const ask = async (url: string, payload?: object) => {
  const out = await v1(ctx, 'POST', url, payload);
  assert.equal(out.statusCode, 202, JSON.stringify(out));
  return { status: out.status, approvalId: out.approval!.id, url: out.approval!.url, tier: out.approval!.tier };
};
/** What the agent reads while it waits (approvals.get). */
const status = async (id: string) => (await v1(ctx, 'GET', `/v1/approvals/${id}`)).result.approval as { status: string; result: Record<string, unknown> | null; live?: Record<string, unknown> };
const roadmapItem = (title: string) => newRoadmapItem(ctx, title);
async function acceptedItem(title: string) {
  const id = await roadmapItem(title);
  assert.equal((await approve(ctx, (await ask(`/v1/items/${id}/accept`, { goalUsd: 40 })).approvalId)).status, 'done');
  return id;
}
/** The config revision a change is based on. */
const revision = async () => (await v1(ctx, 'GET', `/v1/projects/${PROJECT_SLUG}/config`)).result.revision as number;
const config = async (section: string, changes: object) => v1(ctx, 'POST', `/v1/projects/${PROJECT_SLUG}/config/${section}`, section === 'support' ? { revision: await revision(), support: changes } : { revision: await revision(), changes });
const featureRow = async (id: string) => {
  const { db } = await import('../src/db');
  return db.prepare('SELECT * FROM features WHERE id = ?').get(id) as Record<string, string | null>;
};

test('the agent asks; nothing happens until the maintainer approves; the link carries only an id', async () => {
  const id = await roadmapItem('Needs a price');
  const asked = await ask(`/v1/items/${id}/accept`, { goalUsd: 25, days: 30 });
  assert.equal(asked.status, 'approval_required');
  assert.equal(asked.tier, 'passkey');
  assert.equal(asked.url, `${ORIGIN}/admin/approve?id=${asked.approvalId}`);
  assert.equal((await featureRow(id)).status, 'roadmap', 'not accepted yet');
  assert.equal((await ask(`/v1/items/${id}/accept`, { goalUsd: 25, days: 30 })).approvalId, asked.approvalId, 'asking twice is one request');
  const done = await approve(ctx, asked.approvalId);
  assert.equal(done.status, 'done');
  assert.equal((await featureRow(id)).status, 'accepted');
  assert.equal((await status(asked.approvalId)).status, 'done', 'the agent sees an explicit completion');
});

test('no token can approve: not the agent’s, not the bootstrap secret, not with a stolen assertion', async () => {
  const id = await roadmapItem('Token approval');
  const { approvalId } = await ask(`/v1/items/${id}/accept`, { goalUsd: 25 });
  for (const headers of [agent, { authorization: `Bearer ${BOOTSTRAP_TOKEN}` }, {}]) {
    assert.ok([401, 403].includes((await call('POST', `/api/admin/approvals/${approvalId}/options`, headers, { decision: 'approve' })).statusCode));
    assert.ok([401, 403].includes((await call('POST', `/api/admin/approvals/${approvalId}/decide`, headers, { decision: 'approve' })).statusCode));
  }
  // A real assertion over this approval's own challenge, taken from the maintainer's browser, is no use without their session.
  const stolen = ctx.passkey.assert(body(await call('POST', `/api/admin/approvals/${approvalId}/options`, ctx.owner, { decision: 'approve' })));
  for (const headers of [agent, { authorization: `Bearer ${BOOTSTRAP_TOKEN}` }, {}]) {
    assert.ok([401, 403].includes((await call('POST', `/api/admin/approvals/${approvalId}/decide`, headers, { decision: 'approve', assertion: stolen })).statusCode));
  }
  assert.equal((await featureRow(id)).status, 'roadmap');
  // The bootstrap secret is spent once a passkey exists: it can't enrol a second (an attacker's).
  assert.equal((await call('POST', '/api/admin/passkey/options', { authorization: `Bearer ${BOOTSTRAP_TOKEN}` })).statusCode, 403);
  // A signed-in session still needs the fresh passkey assertion for money.
  const res = await call('POST', `/api/admin/approvals/${approvalId}/decide`, ctx.owner, { decision: 'approve' });
  assert.equal(body<{ error: string }>(res).error, 'passkey_required');
  assert.equal((await featureRow(id)).status, 'roadmap');
});

test('an assertion is bound to one approval and one decision, used once, from this origin only', async () => {
  const a = (await ask(`/v1/items/${await roadmapItem('Bound A')}/accept`, { goalUsd: 25 })).approvalId;
  const b = (await ask(`/v1/items/${await roadmapItem('Bound B')}/accept`, { goalUsd: 25 })).approvalId;
  const optsA = body<{ challenge: string }>(await call('POST', `/api/admin/approvals/${a}/options`, ctx.owner, { decision: 'approve' }));
  const forA = ctx.passkey.assert(optsA);
  // Signed for A, presented for B: refused.
  assert.equal(body<{ error: string }>(await call('POST', `/api/admin/approvals/${b}/decide`, ctx.owner, { decision: 'approve', assertion: forA })).error, 'challenge_unknown_or_used');
  // Signed to reject, presented as approve: refused.
  const rejectOpts = body<{ challenge: string }>(await call('POST', `/api/admin/approvals/${b}/options`, ctx.owner, { decision: 'reject' }));
  assert.equal(body<{ error: string }>(await call('POST', `/api/admin/approvals/${b}/decide`, ctx.owner, { decision: 'approve', assertion: ctx.passkey.assert(rejectOpts) })).error, 'challenge_unknown_or_used');
  // A lookalike page's origin: the signature is refused (a passkey is bound to its site).
  const optsB = body<{ challenge: string }>(await call('POST', `/api/admin/approvals/${b}/options`, ctx.owner, { decision: 'approve' }));
  const phished = ctx.passkey.assert(optsB, { origin: 'https://board-example.com.approve-upfund.dev' });
  assert.equal(body<{ error: string }>(await call('POST', `/api/admin/approvals/${b}/decide`, ctx.owner, { decision: 'approve', assertion: phished })).error, 'passkey_not_verified');
  // A different authenticator (not the enrolled passkey): refused.
  const stranger = fakePasskey(ORIGIN).assert(body(await call('POST', `/api/admin/approvals/${b}/options`, ctx.owner, { decision: 'approve' })));
  assert.equal(body<{ error: string }>(await call('POST', `/api/admin/approvals/${b}/decide`, ctx.owner, { decision: 'approve', assertion: stranger })).error, 'unknown_passkey');
  // The right one approves A, once; replaying it does nothing more.
  assert.equal(body<{ status: string }>(await call('POST', `/api/admin/approvals/${a}/decide`, ctx.owner, { decision: 'approve', assertion: forA })).status, 'done');
  assert.equal(body<{ error: string }>(await call('POST', `/api/admin/approvals/${a}/decide`, ctx.owner, { decision: 'approve', assertion: forA })).error, 'not_pending');
  assert.equal((await approve(ctx, b, 'reject')).status, 'rejected');
});

test('the session is the passkey’s alone, and only from our own origin', async () => {
  const id = await roadmapItem('Cross-site');
  const { approvalId } = await ask(`/v1/items/${id}/accept`, { goalUsd: 25 });
  const res = await call('POST', `/api/admin/approvals/${approvalId}/options`, { ...ctx.owner, origin: 'https://evil.example' }, { decision: 'approve' });
  assert.equal(res.statusCode, 401, 'a cross-origin request with the cookie is not a session');
  assert.equal((await call('POST', '/api/admin/session', {}, fakePasskey(ORIGIN).assert({ challenge: 'made-up' }))).statusCode, 400);
});

test('the approval page’s effect is computed now, shows destinations, and refuses when the request changed', async () => {
  const id = await acceptedItem('Changes under it');
  const { approvalId } = await ask(`/v1/items/${id}/ship`, { url: 'https://github.com/example/app/releases/tag/v2' });
  const live = (await status(approvalId)).live as { summary: string; destinations: string[]; details: { link_domain: string }; changed_since_request: boolean };
  assert.deepEqual(live.destinations, ['https://github.com/example/app/releases/tag/v2']);
  assert.equal(live.details.link_domain, 'github.com');
  assert.equal(live.changed_since_request, false);
  // Before approval, the agent edits the item (the edit itself needs approval; the owner grants it).
  const edit = await ask(`/v1/items/${id}/edit-accepted`, { body: 'A different spec' });
  assert.equal((await approve(ctx, edit.approvalId)).status, 'done');
  assert.equal(((await status(approvalId)).live as { changed_since_request: boolean }).changed_since_request, true);
  const refused = await call('POST', `/api/admin/approvals/${approvalId}/decide`, ctx.owner, {
    decision: 'approve',
    assertion: ctx.passkey.assert(body(await call('POST', `/api/admin/approvals/${approvalId}/options`, ctx.owner, { decision: 'approve' }))),
  });
  assert.equal(body<{ error: string }>(refused).error, 'changed_since_request');
  assert.equal((await featureRow(id)).status, 'accepted', 'not shipped');
});

test('approvals expire after 24 hours; the agent can withdraw its own', async () => {
  const id = await roadmapItem('Expiring');
  const a = (await ask(`/v1/items/${id}/accept`, { goalUsd: 25 })).approvalId;
  const { db } = await import('../src/db');
  db.prepare("UPDATE approvals SET expires_at = '2000-01-01T00:00:00Z' WHERE id = ?").run(a);
  assert.equal((await status(a)).status, 'expired');
  const b = (await ask(`/v1/items/${id}/accept`, { goalUsd: 30 })).approvalId;
  assert.equal((await v1(ctx, 'POST', `/v1/approvals/${b}/withdraw`)).result.approval.status, 'withdrawn');
  assert.equal((await approve(ctx, b)).status, 'withdrawn', 'a withdrawn request can’t be approved');
});

test('shipping waits out the undo window; the agent can undo inside it, never charge early', async () => {
  const id = await acceptedItem('Undo me');
  const shipped = await approve(ctx, (await ask(`/v1/items/${id}/ship`, { url: 'https://example.com/v1' })).approvalId);
  assert.equal(shipped.status, 'done');
  assert.ok((shipped.result as { charge_after: string }).charge_after, 'charges wait for the window');
  assert.equal((await featureRow(id)).status, 'shipping');
  assert.equal((await v1(ctx, 'POST', `/v1/items/${id}/undo-ship`)).status, 'done');
  assert.equal((await featureRow(id)).status, 'accepted');
  assert.equal((await featureRow(id)).ship_url, null);
});

test('H3: loosening the vote guards, releasing holds and editing a priced item all wait for approval', async () => {
  const voting = await config('voting', { proofs: [], graceVotesPerProfile: 1000 });
  assert.equal(voting.statusCode, 202);
  const { db } = await import('../src/db');
  assert.equal((db.prepare('SELECT voting FROM projects WHERE slug = ?').get(PROJECT_SLUG) as { voting: string | null }).voting, null, 'unchanged until approved');
  // A held vote to release (a release names the holds it covers, so it needs one: N5).
  db.prepare("INSERT INTO votes (id, feature_id, browser_token, status, reasons, signals) VALUES (?, ?, ?, 'held', 'private_tab_repeat', '{}')").run(crypto.randomUUID(), ctx.featureId, crypto.randomUUID());
  const release = await v1(ctx, 'POST', `/v1/projects/${PROJECT_SLUG}/holds/release`, { kind: 'vote', reason: 'private_tab_repeat' });
  assert.deepEqual([release.statusCode, release.approval!.tier], [202, 'passkey']);
  const reject = await v1(ctx, 'POST', `/v1/projects/${PROJECT_SLUG}/holds/reject`, { kind: 'vote', reason: 'private_tab_repeat' });
  assert.deepEqual([reject.statusCode, reject.approval!.tier], [202, 'confirm'], 'rejecting is hard to undo: one click');
  // Editing text: one click while unpriced (public text in the maintainer's voice), a passkey
  // approval once funders could be bound to it.
  const draft = await roadmapItem('Draft text');
  const draftEdit = await v1(ctx, 'POST', `/v1/items/${draft}/update`, { body: 'fine to edit' });
  assert.deepEqual([draftEdit.statusCode, draftEdit.approval!.tier], [202, 'confirm']);
  const priced = await acceptedItem('Priced text');
  assert.equal((await v1(ctx, 'POST', `/v1/items/${priced}/update`, { title: 'Something else' })).error, 'terms_frozen_after_acceptance');
  assert.equal((await ask(`/v1/items/${priced}/edit-accepted`, { title: 'Something else' })).tier, 'passkey');
  assert.equal((await featureRow(priced)).title, 'Priced text');
});

test('money settings: funding and the Support link wait for approval; the terms of accepted items stay frozen', async () => {
  const before = await acceptedItem('Frozen terms');
  const put = await config('funding', { funderCancel: 'never', defaultDeadlineDays: 120 });
  assert.equal(put.statusCode, 202);
  assert.equal((await approve(ctx, put.approval!.id)).status, 'done');
  assert.equal(JSON.parse(String((await featureRow(before)).terms)).funderCancel, 'before_charge', 'already accepted: unchanged');
  const later = await acceptedItem('New terms');
  assert.equal(JSON.parse(String((await featureRow(later)).terms)).funderCancel, 'never');
  // Out-of-range and unknown values are refused when asked, not after approval.
  assert.equal((await config('funding', { defaultDeadlineDays: 7 })).statusCode, 400);
  // The Support link: only the maintainer's own kind of page, and the destination is shown.
  assert.equal((await config('support', { provider: 'github-sponsors', url: 'https://evil.example/pay' })).statusCode, 400);
  const link = await config('support', { provider: 'github-sponsors', url: 'https://github.com/sponsors/example' });
  assert.deepEqual((await status(link.approval!.id)).live!.destinations, ['https://github.com/sponsors/example']);
  // Leaving pledge mode is refused while pledges are live.
  const r = await ctx.app.inject({ method: 'POST', url: `/api/features/${later}/pledge`, payload: { amount_cents: 1000 }, remoteAddress: '10.8.0.1' });
  assert.equal(r.statusCode, 200, r.body);
  const session = body<{ checkout_url: string }>(r).checkout_url.split('/checkout/')[1];
  await fetch(`${fake.baseUrl}/checkout/${session}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: 'f@example.test', behavior: 'ok', action: 'save' }), redirect: 'manual' });
  await fake.idle();
  const off = await config('funding', { mode: 'support' });
  const refused = await approve(ctx, off.approval!.id);
  assert.equal(refused.status, 'failed');
  assert.equal(refused.result!.error, 'live_pledges_first');
});

test('funders’ details are the passkey session’s only; no pledge stores its manage link', async () => {
  assert.equal((await v1(ctx, 'GET', '/v1/audit')).error, 'owner_only');
  assert.equal((await v1(ctx, 'GET', '/v1/notices')).error, 'owner_only');
  const audit = (await v1(ctx, 'GET', '/v1/audit', undefined, ctx.owner)).result as { pledges: Record<string, unknown>[] };
  assert.ok(audit.pledges.length > 0);
  const { db } = await import('../src/db');
  assert.deepEqual((db.prepare("SELECT DISTINCT manage_token FROM pledges").all() as { manage_token: string }[]).map((r) => r.manage_token), [""]);
});

test('the approvals page runs no inline script and can’t be framed', async () => {
  for (const url of ['/admin/approve', '/admin/approve.js']) {
    const res = await ctx.app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-security-policy']), /script-src 'self'.*frame-ancestors 'none'/);
  }
  const page = (await ctx.app.inject({ method: 'GET', url: '/admin/approve' })).body;
  assert.ok(!/<script>(?!<\/script>)/.test(page) && page.includes('src="/admin/approve.js"'), 'script is external');
});

test('every maintainer page carries the same bar: there from the start when signed in, hidden when not', async () => {
  const urls = ['/admin', '/admin/approve', '/admin/approve?id=x', '/admin/account', '/admin/connect/github', '/admin/connect/github/callback', '/admin/remixes', '/admin/payments'];
  const bar = async (url: string, headers?: Record<string, string>) => /<header class="top"[\s\S]*<\/header>/.exec((await ctx.app.inject({ method: 'GET', url, headers })).body)?.[0];
  const signedIn = await bar('/admin', ctx.owner);
  const signedOut = await bar('/admin');
  assert.ok(signedIn && !/id="top" hidden/.test(signedIn) && /href="\/admin\/approve" aria-keyshortcuts="6">/.test(signedIn) && /href="\/admin#\/" aria-keyshortcuts="0"/.test(signedIn));
  assert.match(String(signedOut), /id="top" hidden/);
  for (const url of urls) {
    assert.equal(await bar(url, ctx.owner), signedIn, url);
    assert.equal(await bar(url), signedOut, url);
  }
});

test('the board shows the funding mode, and no Support link until it is approved; a funder’s pledge page keeps the text they agreed to', async () => {
  const board = body<{ funding: { mode: string; pledges: boolean; support: { provider: string; url: string } | null } }>(await ctx.app.inject({ method: 'GET', url: `/api/projects/${PROJECT_SLUG}` }));
  assert.equal(board.funding.mode, 'both');
  assert.equal(board.funding.pledges, true);
  // (the Support link proposed earlier in this file is still waiting for approval)
  assert.equal(board.funding.support, null);
  const { db } = await import('../src/db');
  const pledge = db.prepare("SELECT p.id, p.feature_id FROM pledges p WHERE p.status = 'active' LIMIT 1").get() as { id: string; feature_id: string };
  const edit = await ask(`/v1/items/${pledge.feature_id}/edit-accepted`, { title: 'Renamed after pledging' });
  assert.equal((await approve(ctx, edit.approvalId)).status, 'done');
  const view = body<{ pledge: { feature_title: string; agreed: { title: string }; edited_since: boolean } }>(await ctx.app.inject({ method: 'GET', url: `/api/pledges/${pledge.id}` }));
  assert.equal(view.pledge.feature_title, 'Renamed after pledging');
  assert.equal(view.pledge.agreed.title, 'New terms');
  assert.equal(view.pledge.edited_since, true);
  const notices = (await v1(ctx, 'GET', '/v1/notices', undefined, ctx.owner)).result.notices as { kind: string; pledge_id: string }[];
  assert.ok(notices.some((n) => n.kind === 'item_edited' && n.pledge_id === pledge.id), 'the funder is told');
});

test('money pages can’t be framed or steered by the page that opened them, and pledge links do only one thing: cancel', async () => {
  for (const url of ['/pledge/done?pledge=x', '/pledge/cancel', '/pledge/manage?pledge=x&t=y']) {
    const res = await ctx.app.inject({ method: 'GET', url });
    assert.match(String(res.headers['content-security-policy']), /frame-ancestors 'none'/);
    assert.equal(res.headers['cross-origin-opener-policy'], 'same-origin');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
  }
  // The manage secret reaches exactly one pledge route, and it cancels (H4): no amount change.
  const routes = ctx.app.printRoutes({ commonPrefix: false });
  assert.ok(routes.includes('cancel'));
  assert.ok(!/pledges\/:id\/(amount|raise|update|change)/.test(routes));
});
