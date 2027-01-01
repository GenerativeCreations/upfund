import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { approve, attachFakeStripe, body, createTestApp, maintainer, PROJECT_SLUG, roadmapItem, v1, type TestApp } from './helpers';
import type { FakeStripe } from '../src/dev/fake-stripe';

// Match offers ("a match") through the server and the REAL Stripe rail against the dev fake Stripe:
// real SDK calls, real signed webhooks. Setup steps covered elsewhere (pricing, shipping) run on the
// engine directly to stay inside the approval rate limit; every step about matching goes through
// the real route, op or approval.
let ctx: TestApp;
let fake: FakeStripe;
before(async () => {
  ctx = await createTestApp({ funding: { shipUndoMinutes: 60, companyPledges: true } });
  fake = await attachFakeStripe(ctx);
});
after(async () => {
  await fake.close();
  await ctx.close();
});

const DAY = 86_400_000;
let ips = 0;
const pub = (method: 'GET' | 'POST', url: string, payload?: object) => ctx.app.inject({ method, url, payload, remoteAddress: `10.7.${++ips >> 8}.${ips & 255}` });
const owner = (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => maintainer(ctx, method, url, payload, 'owner');
const sweepAt = (ms: number) => owner('POST', '/v1/sweep', { now: new Date(Date.now() + ms).toISOString() });
const engine = async () => (await import('../src/pledges')).engine;
const pool = async (id: string) => (await import('../src/db')).db.prepare('SELECT * FROM match_pools WHERE id = ?').get(id) as Record<string, string | number | null>;
const pledgeRow = async (id: string) => (await import('../src/db')).db.prepare('SELECT * FROM pledges WHERE id = ?').get(id) as Record<string, string | number | null>;
const matchesOf = async (poolId: string) => (await import('../src/db')).db.prepare('SELECT * FROM pledges WHERE pool_id = ?').all(poolId) as Record<string, string | number | null>[];
const intentsFor = (pledgeId: string) => [...fake.state.payment_intents.values()].filter((i) => (i.metadata as Record<string, string>)?.pledge_id === pledgeId);
const SPONSOR = { email: 'treasury@sponsor-sentinel.test', name: 'Sentinel Sponsor GmbH', words: 'Sentinel Sponsor' };

/** Ship a second on, so it is strictly after any acceptance in this same second (matches cover items shipped after acceptance). */
const shipLater = async (id: string, url: string) => (await engine()).shipFeature(id, url, new Date(Date.now() + 1500));
async function pricedItem(title: string, goalUsd = 1000) {
  const id = await roadmapItem(ctx, title);
  (await engine()).acceptFeature(id, { goalCents: goalUsd * 100 });
  return id;
}
async function saveCard(session: string, behavior: 'ok' | 'decline' = 'ok', email = 'backer@example.test') {
  const res = await fetch(`${fake.baseUrl}/checkout/${session}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email, behavior, action: 'save' }), redirect: 'manual' });
  assert.equal(res.status, 303);
  await fake.idle();
}
async function pledge(featureId: string, cents: number, behavior: 'ok' | 'decline' = 'ok') {
  const res = await pub('POST', `/api/features/${featureId}/pledge`, { amount_cents: cents });
  assert.equal(res.statusCode, 200, res.body);
  const b = body<{ pledge_id: string; checkout_url: string }>(res);
  await saveCard(b.checkout_url.split('/checkout/')[1], behavior);
  return b.pledge_id;
}
async function cardOffer(featureId: string, o: { cap?: number; ratio?: number; per?: number; recognize?: boolean } = {}) {
  const res = await pub('POST', '/api/matches', { feature_id: featureId, cap_cents: o.cap ?? 10_000, ratio_pct: o.ratio ?? 100, per_pledge_cap_cents: o.per ?? 2500, days: 20, collect_by: 'card', recognize: o.recognize ?? true, recognition: SPONSOR.words });
  assert.equal(res.statusCode, 200, res.body);
  const b = body<{ pool_id: string; checkout_url: string; manage_url: string }>(res);
  assert.match(b.checkout_url, /\/checkout\/cs_test_/);
  await saveCard(b.checkout_url.split('/checkout/')[1], 'ok', SPONSOR.email);
  return { id: b.pool_id, token: new URL(b.manage_url).searchParams.get('t')! };
}
const board = async (id: string) => (await pub('GET', `/r/${id}`)).body;

test('matching is off until the maintainer turns it on in Funding, with the passkey', async () => {
  const id = await pricedItem('Off by default');
  const off = await pub('POST', '/api/matches', { feature_id: id, cap_cents: 10_000, ratio_pct: 100, per_pledge_cap_cents: 2500, days: 20, collect_by: 'card' });
  assert.equal(body<{ error: string }>(off).error, 'matching_off');
  assert.ok(!(await board(id)).includes('match-offer'), 'no offer form while off');
  const revision = (await v1(ctx, 'GET', `/v1/projects/${PROJECT_SLUG}/config`)).result.revision;
  const on = await v1(ctx, 'POST', `/v1/projects/${PROJECT_SLUG}/config/funding`, { revision, changes: { matching: true } });
  assert.equal(on.approval?.tier, 'passkey');
  assert.equal((await approve(ctx, on.approval!.id)).status, 'done');
  assert.ok((await board(id)).includes('match-offer'));
});

test('amounts are single whole numbers inside the bounds; unknown ratios are refused', async () => {
  const id = await pricedItem('Bounds');
  const base = { feature_id: id, cap_cents: 10_000, ratio_pct: 100, per_pledge_cap_cents: 2500, days: 20, collect_by: 'card' };
  for (const [k, v] of [['cap_cents', [10_000]], ['cap_cents', '10000'], ['cap_cents', 100.5], ['days', [3]], ['per_pledge_cap_cents', '500']] as const) {
    const r = await pub('POST', '/api/matches', { ...base, [k]: v });
    assert.equal(body<{ error: string }>(r).error, `${k}_integer`, `${k}=${JSON.stringify(v)}`);
  }
  assert.equal(body<{ error: string }>(await pub('POST', '/api/matches', { ...base, cap_cents: 9_999 })).error, 'cap_out_of_range');
  assert.equal(body<{ error: string }>(await pub('POST', '/api/matches', { ...base, ratio_pct: 150 })).error, 'ratio_out_of_range');
});

let item = '';
let offer = { id: '', token: '' };

test('a card offer waits for the maintainer: shown nowhere, matches nothing, until accepted with the passkey', async () => {
  item = await pricedItem('Matched item', 2000);
  offer = await cardOffer(item);
  const p = await pool(offer.id);
  assert.equal(p.status, 'offered');
  assert.ok(p.payment_method_ref, 'the card was saved through the provider');
  assert.ok(!(await board(item)).includes('upf-match'), 'an unaccepted offer moves nothing public');
  const agentList = await v1(ctx, 'GET', `/v1/projects/${PROJECT_SLUG}/matches`);
  assert.deepEqual(agentList.result.matches, []);
});

test('the agent may ask to accept, never decide; the sponsor’s words reach it only as untrusted data', async () => {
  const asked = await v1(ctx, 'POST', `/v1/matches/${offer.id}/accept`, { recognition: SPONSOR.words });
  assert.equal(asked.statusCode, 202, JSON.stringify(asked));
  assert.equal(asked.approval!.tier, 'passkey');
  for (const view of [await v1(ctx, 'GET', `/v1/approvals/${asked.approval!.id}`), await v1(ctx, 'GET', '/v1/approvals')]) {
    const text = JSON.stringify(view);
    assert.ok(!text.replace(/\{"untrusted":\{"text":"[^"]*"/g, '').includes(SPONSOR.words), 'plain sponsor words');
    assert.ok(!text.includes(SPONSOR.email) && !text.includes(SPONSOR.name));
  }
  const ownerOnly = await v1(ctx, 'GET', `/v1/projects/${PROJECT_SLUG}/match-offers`);
  assert.ok(ownerOnly.statusCode === 403 || ownerOnly.statusCode === 404, 'the agent never reads sponsors’ details');
  assert.equal((await approve(ctx, asked.approval!.id)).status, 'done');
  assert.equal((await pool(offer.id)).status, 'active');
  assert.match(await board(item), /Pledges started here by the end of [A-Z][a-z]+ \d+, \d{4} \(UTC\) are matched \$1 for every \$1 by Sentinel Sponsor, counting up to \$25 of each pledge, up to \$100 in all \(\$100 left\)/);
});

let failed = '';
test('pledges come in; the item ships; nothing is matched inside the undo window or before pledges are collected', async () => {
  await pledge(item, 1000);
  await pledge(item, 4000);
  failed = await pledge(item, 1500, 'decline');
  await shipLater(item, 'https://example.com/releases/m1');
  await sweepAt(30 * 60_000);
  assert.equal((await matchesOf(offer.id)).length, 0, 'inside the undo window');
  await sweepAt(61 * 60_000);
  await fake.idle();
  assert.equal((await pledgeRow(failed)).status, 'action_required');
  assert.equal((await matchesOf(offer.id)).length, 0, 'a pledge is still being collected (its pay link is open)');
});

test('once every pledge is final, exactly one match is charged, on the pool’s card, for collected pledges only', async () => {
  await sweepAt(9 * DAY); // the failed pledge's pay link lapses (7 days): every pledge is final
  await fake.idle();
  assert.equal((await pledgeRow(failed)).status, 'unpaid');
  await sweepAt(9 * DAY + 60_000);
  await fake.idle();
  const ms = await matchesOf(offer.id);
  assert.equal(ms.length, 1);
  assert.equal(ms[0].amount_cents, 1000 + 2500, '$10 + the first $25 of $40; never the unpaid one');
  assert.equal(ms[0].status, 'collected');
  const intents = intentsFor(String(ms[0].id));
  assert.equal(intents.length, 1, 'one charge');
  assert.equal(intents[0].payment_method, (await pool(offer.id)).payment_method_ref);
  // The audit lists every line, the board numbers match the records.
  const audit = JSON.parse((await owner('GET', '/v1/audit')).body);
  assert.equal(audit.ok, true, JSON.stringify(audit.problems));
  // Again, days later with Stripe's keys forgotten: still one match, one charge.
  await fetch(`${fake.baseUrl}/_dev/forget-idempotency`, { method: 'POST' });
  await sweepAt(12 * DAY);
  await fake.idle();
  assert.equal((await matchesOf(offer.id)).length, 1);
  assert.equal(intentsFor(String(ms[0].id)).length, 1);
});

test('a matched pledge later refunded is flagged for the maintainer (never silent)', async () => {
  const [m] = await matchesOf(offer.id);
  const { db } = await import('../src/db');
  const line = db.prepare('SELECT pledge_id FROM match_lines WHERE match_pledge_id = ? LIMIT 1').get(m.id) as { pledge_id: string };
  const paid = await pledgeRow(line.pledge_id);
  (await engine()).onPaymentReversed({ rail: 'stripe', paymentRef: String(paid.payment_ref), kind: 'refunded' });
  const audit = JSON.parse((await owner('GET', '/v1/audit')).body);
  assert.ok(audit.problems.some((x: string) => x.includes(line.pledge_id) && x.includes('refunded')), JSON.stringify(audit.problems));
  const list = JSON.parse((await owner('GET', `/v1/projects/${PROJECT_SLUG}/match-offers`)).body).pools as { id: string; reversed: unknown[] }[];
  assert.equal(list.find((x) => x.id === offer.id)!.reversed.length, 1, 'the Money page shows it');
});

test('a match runs out: a project offer covers two items and stops at its cap', async () => {
  // A project of its own, so the offer covers exactly these two items.
  const { db, uid } = await import('../src/db');
  const projectId = uid();
  db.prepare("INSERT INTO projects (id, slug, name, funding) VALUES (?, 'cap-project', 'Cap Project', ?)").run(projectId, JSON.stringify({ shipUndoMinutes: 60, matching: true }));
  const item = (title: string) => {
    const id = uid();
    db.prepare("INSERT INTO features (id, project_id, title, status, source) VALUES (?, ?, ?, 'roadmap', 'maintainer')").run(id, projectId, title);
    return id;
  };
  const a = item('Cap A');
  const b = item('Cap B');
  for (const id of [a, b]) (await engine()).acceptFeature(id, { goalCents: 100_000 });
  const res = await pub('POST', '/api/matches', { project: 'cap-project', cap_cents: 10_000, ratio_pct: 200, per_pledge_cap_cents: 5000, days: 20, collect_by: 'card' });
  const o = body<{ pool_id: string; checkout_url: string }>(res);
  await saveCard(o.checkout_url.split('/checkout/')[1], 'ok', SPONSOR.email);
  assert.equal((await maintainer(ctx, 'POST', `/v1/matches/${o.pool_id}/accept`, {})).statusCode, 200);
  await pledge(a, 3000); // matched 2:1 → $60
  await pledge(b, 3000); // would be $60, but only $40 is left
  for (const id of [a, b]) await shipLater(id, 'https://example.com/releases/cap');
  await sweepAt(20 * DAY + 2 * 60 * 60_000);
  await fake.idle();
  await sweepAt(20 * DAY + 3 * 60 * 60_000);
  await fake.idle();
  const ms = (await matchesOf(o.pool_id)).filter((m) => m.amount_cents);
  assert.deepEqual(ms.map((m) => m.amount_cents).sort((x, y) => Number(x) - Number(y)), [4000, 6000]);
  assert.ok(ms.every((m) => m.status === 'collected'));
  assert.ok(ms.every((m) => intentsFor(String(m.id)).length === 1));
});

test('the sponsor withdraws from its page (a POST button): funders are told, nothing more is matched, the card is let go', async () => {
  const id = await pricedItem('Withdrawn');
  const o = await cardOffer(id, { recognize: false });
  assert.equal((await maintainer(ctx, 'POST', `/v1/matches/${o.id}/accept`, {})).statusCode, 200);
  const p1 = await pledge(id, 1000);
  const page = await pub('GET', `/match/manage?pool=${o.id}&t=${encodeURIComponent(o.token)}`);
  assert.match(page.body, /<form method="post" action="\/match\/manage"/);
  assert.equal((await pool(o.id)).status, 'active', 'opening the page changes nothing');
  const post = (t: string) => ctx.app.inject({ method: 'POST', url: '/match/manage', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ pool: o.id, t }).toString() });
  assert.equal((await post('nope')).statusCode, 404);
  assert.equal((await post(o.token)).statusCode, 200);
  const p = await pool(o.id);
  assert.equal(p.status, 'withdrawn');
  assert.ok(p.method_released_at, 'its card was let go');
  const { db } = await import('../src/db');
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM notices WHERE pledge_id = ? AND kind = 'match_withdrawn'").get(p1) as { n: number }).n, 1);
  await shipLater(id, 'https://example.com/releases/w');
  await sweepAt(40 * DAY);
  assert.equal((await matchesOf(o.id)).length, 0);
});

test('an item that expires is never matched; the offer ends and its card is let go', async () => {
  const id = await pricedItem('Expires');
  const o = await cardOffer(id, { recognize: false });
  assert.equal((await maintainer(ctx, 'POST', `/v1/matches/${o.id}/accept`, {})).statusCode, 200);
  await pledge(id, 1000);
  await sweepAt(95 * DAY);
  const p = await pool(o.id);
  assert.equal(p.status, 'ended');
  assert.ok(p.method_released_at);
  assert.equal((await matchesOf(o.id)).length, 0);
});

test('an invoice-funded offer: the match is invoiced once, to the sponsor, after collection', async () => {
  const id = await pricedItem('Invoice match');
  const res = await pub('POST', '/api/matches', { feature_id: id, cap_cents: 10_000, ratio_pct: 50, per_pledge_cap_cents: 2500, days: 20, collect_by: 'invoice', name: SPONSOR.name, email: SPONSOR.email, po_number: 'PO-MATCH-1' });
  assert.equal(res.statusCode, 200, res.body);
  const o = body<{ pool_id: string; checkout_url: string | null }>(res);
  assert.equal(o.checkout_url, null);
  assert.equal((await maintainer(ctx, 'POST', `/v1/matches/${o.pool_id}/accept`, {})).statusCode, 200);
  await pledge(id, 3000);
  await shipLater(id, 'https://example.com/releases/i');
  await sweepAt(100 * DAY);
  await fake.idle();
  await sweepAt(100 * DAY + 60_000); // the pledge's charge has been heard back: now the match
  await fake.idle();
  const [m] = await matchesOf(o.pool_id);
  assert.equal(m.amount_cents, 1250);
  assert.equal(m.status, 'invoiced');
  const invoices = [...fake.state.invoices.values()].filter((i) => (i.metadata as Record<string, string>)?.pledge_id === m.id);
  assert.equal(invoices.length, 1);
  assert.deepEqual(invoices[0].custom_fields, [{ name: 'PO number', value: 'PO-MATCH-1' }]);
});

test('the sponsor’s private details never reach a public page or an agent', async () => {
  const surfaces = [
    (await pub('GET', `/api/projects/${PROJECT_SLUG}`)).body,
    (await pub('GET', `/p/${PROJECT_SLUG}`)).body,
    (await pub('GET', `/r/${item}`)).body,
    JSON.stringify(await v1(ctx, 'GET', `/v1/projects/${PROJECT_SLUG}/matches`)),
    JSON.stringify(await v1(ctx, 'GET', `/v1/projects/${PROJECT_SLUG}/decisions`)),
    JSON.stringify(await v1(ctx, 'GET', `/v1/items/${item}`)),
  ];
  for (const t of surfaces) for (const s of [SPONSOR.email, SPONSOR.name, 'PO-MATCH-1']) assert.ok(!t.includes(s), `leaked ${s}`);
});

test('the database refuses a second match on the same (offer, item), whatever the engine does', async () => {
  const { sqliteStore } = await import('../src/pledges/sqlite-store');
  const [m] = await matchesOf(offer.id);
  const twin = { ...(m as unknown as import('../src/core').Pledge), id: 'twin-match', pool_id: String(m.pool_id) } as import('../src/core').Pledge & { pool_id: string };
  assert.equal(sqliteStore.insertMatchPledge(twin, []), false);
  assert.equal((await matchesOf(offer.id)).length, 1);
});

// ─── Review fixes: P1 (secret pages), P2/P6 (a match is never a company promise or a pledge), P3 ──

test('P1: the sponsor’s page shows nothing without its secret; a wrong secret answers like an unknown offer', async () => {
  const id = await pricedItem('Secret page', 500);
  const res = await pub('POST', '/api/matches', { feature_id: id, cap_cents: 10_000, ratio_pct: 100, per_pledge_cap_cents: 2500, days: 20, collect_by: 'invoice', name: SPONSOR.name, email: SPONSOR.email });
  const b = body<{ pool_id: string; manage_url: string }>(res);
  const token = new URL(b.manage_url).searchParams.get('t')!;
  for (const url of [`/match/manage?pool=${b.pool_id}`, `/match/manage?pool=${b.pool_id}&t=wrong`, `/match/manage?pool=no-such-offer&t=${encodeURIComponent(token)}`]) {
    const r = await pub('GET', url);
    assert.equal(r.statusCode, 404, url);
    assert.ok(!r.body.includes(SPONSOR.email) && !r.body.includes('You offer to match'), `${url} leaked the offer`);
  }
  const ok = await pub('GET', `/match/manage?pool=${b.pool_id}&t=${encodeURIComponent(token)}`);
  assert.equal(ok.statusCode, 200);
  assert.ok(ok.body.includes('You offer to match'));
});

test('P1: no public surface hands out a match offer’s id', async () => {
  const id = await pricedItem('Listed', 500);
  const o = await cardOffer(id, { recognize: false });
  assert.equal((await maintainer(ctx, 'POST', `/v1/matches/${o.id}/accept`, {})).statusCode, 200);
  const listed = await v1(ctx, 'GET', `/v1/projects/${PROJECT_SLUG}/matches`);
  assert.ok(listed.result.matches.length > 0);
  for (const m of listed.result.matches) assert.equal('id' in m, false);
  const { db } = await import('../src/db');
  for (const { id } of db.prepare('SELECT id FROM match_pools').all() as { id: string }[]) {
    for (const t of [(await pub('GET', `/p/${PROJECT_SLUG}`)).body, (await pub('GET', `/api/projects/${PROJECT_SLUG}`)).body, JSON.stringify(listed)]) assert.ok(!t.includes(id), 'a pool id is public');
  }
});

test('P1 sweep: every other GET that pledgers or companies are sent to shows nothing private', async () => {
  const { db } = await import('../src/db');
  const anyMatch = db.prepare('SELECT id FROM pledges WHERE pool_id IS NOT NULL LIMIT 1').get() as { id: string };
  const promised = await ctx.app.inject({ method: 'POST', url: `/api/features/${await pricedItem('Promised')}/company-pledge`, payload: { amount_cents: 30_000, name: SPONSOR.name, email: SPONSOR.email }, remoteAddress: '10.78.0.1' });
  assert.equal(promised.statusCode, 200, promised.body);
  const anyPromise = { id: body<{ pledge_id: string }>(promised).pledge_id };
  for (const url of [
    `/api/pledges/${anyMatch.id}`, // the public pledge view: no email, no provider ids, by design
    `/api/pledges/${anyPromise.id}`,
    `/pledge/manage?pledge=${anyMatch.id}&t=wrong`, // a static page; its data is the public view above
    `/pledge/company/confirm?pledge=pool:${anyMatch.id}&t=wrong`, // shows a button only; the POST checks the secret
    `/pledge/done?pledge=${anyMatch.id}&t=wrong`,
    `/pledge/cancel?pledge=${anyMatch.id}&t=wrong`,
  ]) {
    const r = await pub('GET', url);
    for (const s of [SPONSOR.email, SPONSOR.name, 'PO-MATCH-1', 'backer@example.test', 'cus_', 'pm_']) assert.ok(!r.body.includes(s), `${url} shows ${s}`);
  }
});

test('P2: an invoiced match is never shown or listed as a company promise', async () => {
  const { db } = await import('../src/db');
  const m = db.prepare("SELECT id, feature_id FROM pledges WHERE pool_id IS NOT NULL AND collect_by = 'invoice' LIMIT 1").get() as { id: string; feature_id: string };
  db.prepare("UPDATE pledges SET status = 'invoiced' WHERE id = ?").run(m.id); // as while its invoice is unpaid
  const f = body<{ features: { id: string; invoiced_cents: number; promised_cents: number }[] }>(await pub('GET', `/api/projects/${PROJECT_SLUG}`)).features.find((x) => x.id === m.feature_id)!;
  assert.equal(f.invoiced_cents, 0);
  assert.equal(f.promised_cents, 0);
  assert.ok(!(await board(m.feature_id)).includes('class="money-line upf-invoiced"'), 'no "invoiced to 1 company" line');
  const list = JSON.parse((await owner('GET', `/v1/projects/${PROJECT_SLUG}/company-promises`)).body).promises as { id: string }[];
  assert.ok(!list.some((x) => x.id === m.id), 'not in the company list');
  const asked = await v1(ctx, 'POST', `/v1/pledges/${m.id}/accept-company`, {});
  assert.equal(asked.statusCode, 404, 'the company ops refuse a match');
  db.prepare("UPDATE pledges SET status = 'collected' WHERE id = ?").run(m.id);
});

test('P6 + nits: a match row is never cancellable by a pledge link, never told of an edit, never a backer', async () => {
  const { db } = await import('../src/db');
  const { engine: e, manageUrl } = await import('../src/pledges');
  const m = db.prepare("SELECT id, feature_id FROM pledges WHERE pool_id IS NOT NULL AND collect_by = 'card' AND status = 'collected' LIMIT 1").get() as { id: string; feature_id: string };
  const token = new URL(manageUrl('http://x', m.id)).searchParams.get('t')!;
  const cancel = await ctx.app.inject({ method: 'POST', url: `/api/pledges/${m.id}/cancel`, payload: { token } });
  assert.equal(cancel.statusCode, 404);
  await assert.rejects(e.cancelPledge(m.id, token), /pledge_not_found/);
  const before = body<{ features: { id: string; backers: number }[] }>(await pub('GET', `/api/projects/${PROJECT_SLUG}`)).features.find((x) => x.id === m.feature_id)!.backers;
  db.prepare("UPDATE pledges SET status = 'action_required' WHERE id = ?").run(m.id); // a match still waiting on its sponsor
  const asked = await v1(ctx, 'POST', `/v1/items/${m.feature_id}/edit-accepted`, { title: 'Edited after the match' }, ctx.owner);
  assert.equal((await approve(ctx, asked.approval!.id)).status, 'done');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM notices WHERE pledge_id = ?').get(m.id) as { n: number }).n, 0, 'the sponsor is not emailed a pledge link');
  const f = body<{ features: { id: string; backers: number; pledged_cents: number }[] }>(await pub('GET', `/api/projects/${PROJECT_SLUG}`)).features.find((x) => x.id === m.feature_id)!;
  assert.equal(f.backers, before, 'a match is never a backer');
  assert.equal(f.pledged_cents, 0, 'a match waiting on its sponsor is not "pledged"');
  db.prepare("UPDATE pledges SET status = 'collected' WHERE id = ?").run(m.id);
});

test('P3: once a match’s end date passes, its line and its public listing go (new pledges would not be matched)', async () => {
  const id = await pricedItem('Ends soon', 500);
  const o = await cardOffer(id, { recognize: false });
  assert.equal((await maintainer(ctx, 'POST', `/v1/matches/${o.id}/accept`, {})).statusCode, 200);
  assert.ok((await board(id)).includes('upf-match'));
  const { db } = await import('../src/db');
  db.prepare('UPDATE match_pools SET ends_at = ? WHERE id = ?').run(new Date(Date.now() - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z'), o.id);
  assert.ok(!(await board(id)).includes('upf-match'), 'no line past the end date');
  const listed = await v1(ctx, 'GET', `/v1/projects/${PROJECT_SLUG}/matches`);
  assert.ok(!listed.result.matches.some((x: { feature_id: string }) => x.feature_id === id));
});

test('L3: the billing-correction op refuses a sponsor’s match, with a plain message', async () => {
  const { db } = await import('../src/db');
  const m = db.prepare("SELECT id FROM pledges WHERE pool_id IS NOT NULL AND collect_by = 'invoice' LIMIT 1").get() as { id: string };
  const r = await owner('POST', `/v1/pledges/${m.id}/billing`, { email: 'new@example.test' });
  assert.equal(r.statusCode, 409, r.body);
  assert.match(r.body, /match_billing_not_correctable/);
});

const pastShipSecond = async (featureId: string) => {
  const { db } = await import('../src/db');
  const at = Date.parse((db.prepare('SELECT shipped_at FROM features WHERE id = ?').get(featureId) as { shipped_at: string }).shipped_at);
  await new Promise((r) => setTimeout(r, Math.max(0, at + 1000 - Date.now()) + 50));
};

test('P4: the sponsor withdraws after its item shipped: its page says what is still owed before the button and after, and the match is still charged', async () => {
  const title = 'Shipped then withdrawn';
  const id = await pricedItem(title);
  const o = await cardOffer(id, { recognize: false });
  assert.equal((await maintainer(ctx, 'POST', `/v1/matches/${o.id}/accept`, {})).statusCode, 200);
  await pledge(id, 1000);
  await pledge(id, 4000); // counts as $25
  const before = await pub('GET', `/match/manage?pool=${o.id}&t=${encodeURIComponent(o.token)}`);
  assert.ok(!before.body.includes('still be charged'), 'nothing owed before the ship');
  const shipped = await shipLater(id, 'https://example.com/releases/p4');
  await pastShipSecond(id);
  const owedLine = new RegExp(`You may still be charged a match for &#34;${title}&#34;, which shipped on [0-9]+ [A-Z][a-z]+ [0-9]{4}`);
  const page = await pub('GET', `/match/manage?pool=${o.id}&t=${encodeURIComponent(o.token)}`);
  assert.match(page.body, owedLine);
  assert.match(page.body, /Withdrawing stops matching for every item that has not shipped yet/);
  assert.ok(page.body.search(owedLine) < page.body.indexOf('<form method="post" action="/match/manage"'), 'said before the button');
  assert.match(page.body, /unless the maintainer takes that ship back/, 'the undo window is still open');
  const done = await ctx.app.inject({ method: 'POST', url: '/match/manage', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ pool: o.id, t: o.token }).toString() });
  assert.equal(done.statusCode, 200);
  assert.match(done.body, /Your match offer is withdrawn/);
  assert.match(done.body, owedLine, 'the confirmation says it too');
  let p = await pool(o.id);
  assert.equal(p.status, 'withdrawn');
  assert.equal(p.method_released_at, null, 'the card is kept: a match is still owed on it');
  // The undo window closes: the pledges are charged, then the match is worked out and charged.
  await sweepAt(2 * 60 * 60_000);
  await fake.idle();
  await sweepAt(2 * 60 * 60_000 + 60_000);
  await fake.idle();
  const ms = await matchesOf(o.id);
  assert.equal(ms.length, 1);
  assert.equal(ms[0].amount_cents, 1000 + 2500);
  assert.equal(ms[0].status, 'collected');
  assert.equal(intentsFor(String(ms[0].id)).length, 1, 'one charge');
  assert.equal(intentsFor(String(ms[0].id))[0].payment_method, p.payment_method_ref);
  p = await pool(o.id);
  assert.ok(p.method_released_at, 'let go once nothing is awaiting a match');
  const after = await pub('GET', `/match/manage?pool=${o.id}&t=${encodeURIComponent(o.token)}`);
  assert.ok(!after.body.includes('still be charged') && !after.body.includes('<form method="post"'), 'settled: nothing owed, nothing to withdraw');
  assert.ok(shipped);
});

test('P4: the maintainer’s stop says what is still owed before the click, and the match is still charged', async () => {
  const id = await pricedItem('Shipped then stopped');
  const o = await cardOffer(id, { recognize: false });
  assert.equal((await maintainer(ctx, 'POST', `/v1/matches/${o.id}/accept`, {})).statusCode, 200);
  await pledge(id, 2000);
  await shipLater(id, 'https://example.com/releases/p4-stop');
  await pastShipSecond(id);
  const asked = await v1(ctx, 'POST', `/v1/matches/${o.id}/stop`, {});
  assert.equal(asked.statusCode, 202, JSON.stringify(asked));
  const view = JSON.stringify(await v1(ctx, 'GET', `/v1/approvals/${asked.approval!.id}`));
  assert.match(view, /The sponsor may still be charged a match for (#[0-9]+|item [0-9a-f-]+) \\"Shipped then stopped\\", which shipped on [0-9]+ [A-Z][a-z]+ [0-9]{4} \(unless you take that ship back/);
  assert.equal((await approve(ctx, asked.approval!.id)).status, 'done');
  assert.equal((await pool(o.id)).status, 'withdrawn');
  assert.equal((await pool(o.id)).method_released_at, null);
  await sweepAt(2 * 60 * 60_000);
  await fake.idle();
  await sweepAt(2 * 60 * 60_000 + 60_000);
  await fake.idle();
  const ms = await matchesOf(o.id);
  assert.deepEqual(ms.map((m) => [m.amount_cents, m.status]), [[2000, 'collected']]);
  assert.ok((await pool(o.id)).method_released_at);
});

test('P4 review: a merchant name too long for the consent stops the server from starting, with a plain reason', async () => {
  const { merchantNameProblem } = await import('../src/pledges/config');
  assert.equal(merchantNameProblem(undefined), null);
  assert.equal(merchantNameProblem('Example Labs Ltd'), null);
  assert.equal(merchantNameProblem('x'.repeat(60)), null);
  assert.match(String(merchantNameProblem('x'.repeat(77))), /PLEDGE_MERCHANT_NAME is 77 characters; at most 60/);
});

test('P4 review: the owed wording says "may" (a match can come to nothing) and keeps a sent, unpaid invoice listed as such', async () => {
  const { owedSentence } = await import('../src/pledges/pools');
  const base = { featureId: 'f', title: 'T', shippedAt: '2026-11-12T10:00:00Z', undoable: false };
  assert.equal(owedSentence({ ...base, matchCents: null, state: 'pending' }, 'card', '"T"', 'you'), 'You may still be charged a match for "T", which shipped on 12 November 2026. It is worked out on its pledges actually collected, within your cap, and may come to nothing.');
  assert.equal(owedSentence({ ...base, matchCents: 1250, state: 'invoiced' }, 'invoice', '"T"', 'you'), 'A match of $12.50 for "T", which shipped on 12 November 2026, was invoiced to you and is not paid yet.');
  assert.equal(owedSentence({ ...base, matchCents: 3500, state: 'awaiting_payment' }, 'card', '#4 "T"', 'the sponsor'), 'The sponsor may still be charged a match of $35 for #4 "T", which shipped on 12 November 2026 (a request to pay it is open).');
});

test('B: the withdrawal email names the sponsor as the board does, and says plainly when another match still applies', async () => {
  // Starts from fresh network blocks: the file's own address block has used its daily starts by now.
  let block = 0;
  const fresh = (url: string, payload: object) => ctx.app.inject({ method: 'POST', url, payload, remoteAddress: `10.99.${++block}.1` });
  const offer = async (recognize: boolean) => {
    const res = await fresh('/api/matches', { feature_id: id, cap_cents: 10_000, ratio_pct: 100, per_pledge_cap_cents: 2500, days: 20, collect_by: 'card', recognize, recognition: SPONSOR.words });
    assert.equal(res.statusCode, 200, res.body);
    const b = body<{ pool_id: string; checkout_url: string; manage_url: string }>(res);
    await saveCard(b.checkout_url.split('/checkout/')[1], 'ok', SPONSOR.email);
    return { id: b.pool_id, token: new URL(b.manage_url).searchParams.get('t')! };
  };
  const id = await pricedItem('Two matches');
  const named = await offer(true);
  assert.equal((await maintainer(ctx, 'POST', `/v1/matches/${named.id}/accept`, { recognition: SPONSOR.words })).statusCode, 200);
  const unnamed = await offer(false);
  assert.equal((await maintainer(ctx, 'POST', `/v1/matches/${unnamed.id}/accept`, {})).statusCode, 200);
  const started = await fresh(`/api/features/${id}/pledge`, { amount_cents: 1000 });
  assert.equal(started.statusCode, 200, started.body);
  const sp = body<{ pledge_id: string; checkout_url: string }>(started);
  await saveCard(sp.checkout_url.split('/checkout/')[1]);
  const p1 = sp.pledge_id;
  const { db } = await import('../src/db');
  const notice = () => db.prepare("SELECT subject, body FROM notices WHERE pledge_id = ? AND kind = 'match_withdrawn' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(p1) as { subject: string; body: string };
  assert.equal((await maintainer(ctx, 'POST', `/v1/matches/${named.id}/stop`, {})).statusCode, 200);
  let n = notice();
  assert.match(n.subject, /Sentinel Sponsor's match on "Two matches" was withdrawn/);
  assert.match(n.body, /The match Sentinel Sponsor offered on it has been withdrawn, so it no longer applies to your pledge\./);
  assert.match(n.body, /Your pledge is still matched by another sponsor\./);
  assert.doesNotMatch(n.body, /no longer matched\b(?! by)/);
  const post = (pool: string, t: string) => ctx.app.inject({ method: 'POST', url: '/match/manage', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ pool, t }).toString() });
  assert.equal((await post(unnamed.id, unnamed.token)).statusCode, 200);
  n = notice();
  assert.match(n.subject, /A sponsor's match on "Two matches" was withdrawn/);
  assert.match(n.body, /No other match applies to your pledge now\./);
});

test('with email configured, an invoice sponsor is asked to confirm; once confirmed the offer can be accepted', async () => {
  const id = await pricedItem('Confirmed sponsor');
  const realFetch = globalThis.fetch;
  const sent: { to: string[]; text: string }[] = [];
  let resend = 200;
  process.env.RESEND_API_KEY = 'test-key';
  process.env.PLEDGE_EMAIL_FROM = 'board@example.test';
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).startsWith('https://api.resend.com')) return realFetch(url, init);
    if (resend === 200) sent.push(JSON.parse(String(init?.body)));
    return new Response('{}', { status: resend });
  }) as typeof fetch;
  const offer = async () => {
    // Its own network block: the ones above have used up their day's checkouts.
    const payload = { feature_id: id, cap_cents: 10_000, ratio_pct: 100, per_pledge_cap_cents: 2500, days: 20, collect_by: 'invoice', name: SPONSOR.name, email: SPONSOR.email };
    const res = await ctx.app.inject({ method: 'POST', url: '/api/matches', payload, remoteAddress: '10.77.0.1' });
    assert.equal(res.statusCode, 200, res.body);
    await new Promise((r) => setTimeout(r, 20)); // the email goes out on its own
    return body<{ pool_id: string; email_confirmation: string }>(res);
  };
  const waiting = async () => (await v1(ctx, 'GET', '/v1/notices', undefined, ctx.owner)).result.notices as { id: string; kind: string; email: string }[];
  try {
    const o = await offer();
    assert.equal(o.email_confirmation, 'sent');
    assert.deepEqual(sent.map((m) => m.to), [[SPONSOR.email]], 'it said sent: it was');
    assert.equal((await v1(ctx, 'POST', `/v1/matches/${o.pool_id}/accept`, {})).error, 'email_not_confirmed');
    const link = new URL(/https?:\S+company\/confirm\S+/.exec(sent[0].text)![0]);
    const done = await ctx.app.inject({ method: 'POST', url: link.pathname, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: link.searchParams.toString() });
    assert.equal(done.statusCode, 200, done.body);
    assert.equal((await maintainer(ctx, 'POST', `/v1/matches/${o.pool_id}/accept`, {})).statusCode, 200);
    // The provider refuses one: it waits for the maintainer to send by hand, like any notice.
    resend = 500;
    await offer();
    const mine = (await waiting()).filter((n) => n.kind === 'company_confirm' && n.email === SPONSOR.email);
    assert.equal(mine.length, 1);
    assert.equal((await v1(ctx, 'POST', `/v1/notices/${mine[0].id}/sent`, {}, ctx.owner)).status, 'done');
    assert.ok(!(await waiting()).some((n) => n.id === mine[0].id));
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.RESEND_API_KEY;
    delete process.env.PLEDGE_EMAIL_FROM;
  }
});
