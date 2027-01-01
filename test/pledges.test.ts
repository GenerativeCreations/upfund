import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { adoptRequest, attachFakeStripe, body, castVote, createTestApp, maintainer, pricedItem, PROJECT_SLUG, setVoting, type TestApp } from './helpers';
import type { FakeStripe } from '../src/dev/fake-stripe';

// The whole pledge-on-ship loop against the fake Stripe: real Stripe SDK calls, real signed
// webhooks, the real webhook route. Tests run in order and share one database.
let ctx: TestApp;
let fake: FakeStripe;
before(async () => {
  ctx = await createTestApp();
  fake = await attachFakeStripe(ctx);
});
after(async () => {
  await fake.close();
  await ctx.close();
});

const auth = { authorization: 'Bearer ' };
const admin = (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => maintainer(ctx, method, url, payload);
/** The web-only screens (funders' details, notices, the sweep): the passkey session. */
const owner = (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => maintainer(ctx, method, url, payload, 'owner');
const pub = (method: 'GET' | 'POST', url: string, payload?: object) => ctx.app.inject({ method, url, payload });

type BoardFeature = {
  id: string;
  status: string;
  votes: number;
  band: string;
  pledged_cents: number;
  collected_cents: number;
  backers: number;
  goal_cents: number | null;
  deadline_at: string | null;
  pledges_open: boolean;
};
const board = async () => body<{ features: BoardFeature[] }>(await pub('GET', `/api/projects/${PROJECT_SLUG}`)).features;
const onBoard = async (id: string) => (await board()).find((f) => f.id === id)!;
const pledgeRow = async (id: string) => {
  const { db } = await import('../src/db');
  return db.prepare('SELECT * FROM pledges WHERE id = ?').get(id) as Record<string, string | number | null>;
};

let pledgers = 0;
/** Start a pledge and return its id and fake-checkout session id. */
async function startPledge(featureId: string, cents: number) {
  // Each pledger comes from their own address (the route allows 10 pledges/minute per IP).
  const res = await ctx.app.inject({
    method: 'POST',
    url: `/api/features/${featureId}/pledge`,
    payload: { amount_cents: cents },
    remoteAddress: `10.0.0.${++pledgers}`,
  });
  assert.equal(res.statusCode, 200, res.body);
  const b = body<{ pledge_id: string; checkout_url: string; manage_url: string }>(res);
  assert.match(b.checkout_url, /\/checkout\/cs_test_/);
  const token = new URL(b.manage_url).searchParams.get('t')!;
  return { pledgeId: b.pledge_id, session: b.checkout_url.split('/checkout/')[1], url: b.checkout_url, token };
}

/**
 * The pledger fills in the (fake) Stripe page and submits. We do NOT follow the redirect to the
 * success page: this is the "closed the tab" case, and it must still count.
 */
async function saveCard(session: string, behavior: 'ok' | 'auth' | 'decline', email = 'backer@example.test') {
  const res = await fetch(`${fake.baseUrl}/checkout/${session}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email, behavior, action: 'save' }),
    redirect: 'manual',
  });
  assert.equal(res.status, 303);
  await fake.idle();
}

let feature = '';
type Started = Awaited<ReturnType<typeof startPledge>>;
let p1: Started;
let p2: Started;
let p3: Started;

test('a staged request takes votes but not pledges', async () => {
  await setVoting(ctx, { proofs: [] }); // requests here are posted without solving the board's proof-of-work
  const created = await pub('POST', `/api/projects/${PROJECT_SLUG}/features`, { title: 'Offline mode' });
  feature = body<{ feature: { id: string } }>(created).feature.id;
  assert.equal((await pub('POST', `/api/features/${feature}/vote`, { token: 'v1' })).statusCode, 200);
  const res = await pub('POST', `/api/features/${feature}/pledge`, { amount_cents: 500 });
  assert.equal(res.statusCode, 409);
  assert.equal(body<{ error: string }>(res).error, 'not_accepting_pledges');
});

test('accepting prices the request with a 90-day default deadline (a staged request, adopted, in one step)', async () => {
  assert.equal((await ctx.app.inject({ method: 'POST', url: `/v1/items/${feature}/accept`, headers: auth, payload: { goalUsd: 50 } })).statusCode, 401);
  // A stranger's words are never priced: the maintainer adopts it first (it stays on the community list).
  assert.equal(body<{ error: string }>(await admin('POST', `/v1/items/${feature}/accept`, { goalUsd: 50 })).error, 'adopt_first');
  await adoptRequest(ctx, feature, 'Offline mode', 'Work without a connection; sync when back online.');
  const res = await admin('POST', `/v1/items/${feature}/accept`, { goalUsd: 50 });
  assert.equal(res.statusCode, 200, res.body);
  const f = await onBoard(feature);
  assert.equal(f.status, 'accepted');
  assert.equal(f.goal_cents, 5000);
  assert.equal(f.pledges_open, true);
  const days = (Date.parse(f.deadline_at!) - Date.now()) / 86_400_000;
  assert.ok(days > 89.9 && days <= 90, `deadline ${days} days out`);
});

test('amount bounds are enforced', async () => {
  assert.equal((await pub('POST', `/api/features/${feature}/pledge`, { amount_cents: 99 })).statusCode, 400);
  assert.equal((await pub('POST', `/api/features/${feature}/pledge`, { amount_cents: 100_001 })).statusCode, 400);
});

test('starting a pledge records nothing as pledged', async () => {
  p1 = await startPledge(feature, 2500);
  assert.equal((await pledgeRow(p1.pledgeId)).status, 'pending');
  const f = await onBoard(feature);
  assert.equal(f.pledged_cents, 0);
  assert.equal(f.backers, 0);
});

test('the success page alone records nothing (no webhook, no pledge)', async () => {
  // A pledger (or anyone) hitting the return URL without Stripe having saved a card.
  const res = await pub('GET', `/api/pledges/${p1.pledgeId}`);
  assert.equal(body<{ pledge: { status: string } }>(res).pledge.status, 'pending');
  assert.equal((await onBoard(feature)).pledged_cents, 0);
});

test('saving the card and closing the tab: the webhook alone activates the pledge', async () => {
  await saveCard(p1.session, 'ok');
  const row = await pledgeRow(p1.pledgeId);
  assert.equal(row.status, 'active');
  assert.match(String(row.payment_method_ref), /^pm_/);
  assert.match(String(row.setup_ref), /^seti_/);
  assert.match(String(row.customer_ref), /^cus_/);
  assert.equal(row.email, 'backer@example.test');
  const f = await onBoard(feature);
  assert.equal(f.pledged_cents, 2500);
  assert.equal(f.backers, 1);
  // Nothing was charged: no PaymentIntent exists.
  assert.equal(fake.state.payment_intents.size, 0);
});

test('the public pledge view carries no email and no provider ids', async () => {
  const res = await pub('GET', `/api/pledges/${p1.pledgeId}`);
  assert.equal(res.statusCode, 200);
  assert.ok(!res.body.includes('backer@example.test'));
  assert.ok(!/pm_|cus_|seti_|cs_test_/.test(res.body));
});

test('a replayed webhook is ignored, and a forged one is rejected', async () => {
  const completed = fake.events.find((e) => e.type === 'checkout.session.completed')!;
  assert.equal(completed.status, 200);
  // Replay: same event id → duplicate.
  const s = fake.state.sessions.get(p1.session)!;
  const payload = JSON.stringify({
    id: completed.id,
    object: 'event',
    type: 'checkout.session.completed',
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    data: { object: s },
  });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', 'whsec_test_fixture').update(`${t}.${payload}`).digest('hex');
  const replay = await ctx.app.inject({
    method: 'POST',
    url: '/api/webhooks/stripe',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${sig}` },
    payload,
  });
  assert.equal(replay.statusCode, 200);
  assert.equal(body<{ duplicate: boolean }>(replay).duplicate, true);

  const forged = await ctx.app.inject({
    method: 'POST',
    url: '/api/webhooks/stripe',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${'0'.repeat(64)}` },
    payload: payload.replace(completed.id, 'evt_forged'),
  });
  assert.equal(forged.statusCode, 400);

  // A correctly signed LIVE-mode event can't touch test-mode pledges (and vice versa).
  const live = payload.replace(completed.id, 'evt_live_one').replace('"livemode":false', '"livemode":true');
  const sigLive = createHmac('sha256', 'whsec_test_fixture').update(`${t}.${live}`).digest('hex');
  const crossed = await ctx.app.inject({
    method: 'POST',
    url: '/api/webhooks/stripe',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${sigLive}` },
    payload: live,
  });
  assert.equal(body<{ ignored: string }>(crossed).ignored, 'mode_mismatch');
  assert.equal((await onBoard(feature)).backers, 1);
});

test('price and deadline are frozen once someone has pledged', async () => {
  const res = await admin('POST', `/v1/items/${feature}/accept`, { goalUsd: 10 });
  assert.equal(res.statusCode, 409);
  assert.equal(body<{ error: string }>(res).error, 'terms_locked_by_pledges');
});

test('money outranks votes, and votes never count as dollars (Eisenhower bands)', async () => {
  // Counted votes are public only when the developer opts in (security H1); this test reads them.
  await setVoting(ctx, { proofs: [], publicCount: { show: ['interest', 'votes'] } });
  const other = body<{ feature: { id: string } }>(
    await pub('POST', `/api/projects/${PROJECT_SLUG}/features`, { title: 'Many votes, no money' }),
  ).feature.id;
  for (let i = 0; i < 5; i++) await castVote(ctx, other, { ip: `203.0.113.${i + 1}` });
  assert.equal((await admin('POST', `/v1/projects/${PROJECT_SLUG}/tally`)).statusCode, 200);
  const ranked = await board();
  assert.equal(ranked[0].id, feature, 'the pledged request ranks first');
  assert.equal(ranked[0].band, 'funded', 'money, no votes');
  const o = ranked.find((f) => f.id === other)!;
  assert.equal(o.votes, 5);
  assert.equal(o.band, 'next', 'votes, no money');
  assert.equal(o.pledged_cents, 0);
});

test('second pledge needs authentication at charge time; third is abandoned mid-checkout', async () => {
  p2 = await startPledge(feature, 1000);
  await saveCard(p2.session, 'auth', 'second@example.test');
  p3 = await startPledge(feature, 700);
  assert.equal((await onBoard(feature)).pledged_cents, 3500);
});

test('shipping requires a public https link', async () => {
  for (const url of ['', 'not a url', 'http://example.com/release', 'https://localhost/x', 'https://127.0.0.1/x']) {
    const res = await admin('POST', `/v1/items/${feature}/ship`, { url });
    assert.equal(res.statusCode, 400, `accepted ${JSON.stringify(url)}`);
  }
  assert.equal((await onBoard(feature)).status, 'accepted');
});

test('shipping charges each saved card once; a failed charge gets a pay link', async () => {
  const res = await admin('POST', `/v1/items/${feature}/ship`, { url: 'https://github.com/example/app/releases/tag/v1.2.0' });
  assert.equal(res.statusCode, 200, res.body);
  const r = body<Record<string, unknown>>(res);
  assert.deepEqual(
    { submitted: r.submitted, action_required: r.action_required, errors: r.errors, canceled: r.canceled, released: r.released, late: r.late },
    { submitted: 1, action_required: 1, errors: 0, canceled: 1, released: 0, late: false },
  );
  await fake.idle();

  const one = await pledgeRow(p1.pledgeId);
  assert.equal(one.status, 'collected', 'collected once Stripe’s payment_intent.succeeded arrived');
  assert.match(String(one.payment_ref), /^pi_/);
  const pi = fake.state.payment_intents.get(String(one.payment_ref))!;
  assert.equal(pi.amount, 2500);
  assert.equal(pi.off_session, true);
  assert.equal(pi.receipt_email, 'backer@example.test');

  const two = await pledgeRow(p2.pledgeId);
  assert.equal(two.status, 'action_required');
  assert.equal(two.last_error, 'authentication_required');
  assert.match(String(two.pay_link_ref), /^in_/);
  assert.match(String(two.pay_link_url), /\/invoice\/in_/);
  const inv = fake.state.invoices.get(String(two.pay_link_ref))!;
  assert.equal(inv.amount_due, 1000);
  assert.equal(inv.status, 'open');
  assert.equal(inv.sent, true);
  const dueDays = (Date.parse(String(two.pay_link_due_at)) - Date.now()) / 86_400_000;
  assert.ok(dueDays > 6.9 && dueDays <= 7);

  assert.equal((await pledgeRow(p3.pledgeId)).status, 'canceled');
  assert.equal(fake.state.sessions.get(p3.session)!.status, 'expired');

  const f = await onBoard(feature);
  assert.equal(f.status, 'shipped');
  assert.equal(f.collected_cents, 2500);
  assert.equal(f.pledged_cents, 1000, 'the unpaid pledge still shows as pledged, not collected');
});

test('shipping twice or re-running charges never charges again', async () => {
  const before = fake.state.payment_intents.size;
  assert.equal((await admin('POST', `/v1/items/${feature}/ship`, { url: 'https://github.com/x/y' })).statusCode, 409);
  const retry = await admin('POST', `/v1/items/${feature}/retry-charges`);
  assert.equal(retry.statusCode, 200);
  assert.deepEqual(body(retry), { submitted: 0, action_required: 0, errors: 0, released: 0 });
  await fake.idle();
  assert.equal(fake.state.payment_intents.size, before);
});

test('paying the pay link collects the pledge (via invoice.paid)', async () => {
  const two = await pledgeRow(p2.pledgeId);
  const res = await fetch(`${fake.baseUrl}/invoice/${two.pay_link_ref}/pay`, { method: 'POST' });
  assert.equal(res.status, 200);
  await fake.idle();
  const after = await pledgeRow(p2.pledgeId);
  assert.equal(after.status, 'collected');
  assert.match(String(after.payment_ref), /^pi_/);
  const f = await onBoard(feature);
  assert.equal(f.collected_cents, 3500);
  assert.equal(f.pledged_cents, 0);
});

test('a request that misses its deadline releases every pledge uncharged', async () => {
  const lapsing = await pricedItem(ctx, 'Lapses', 20, 14);
  const p = await startPledge(lapsing, 1500);
  await saveCard(p.session, 'ok', 'lapse@example.test');
  const pm = String((await pledgeRow(p.pledgeId)).payment_method_ref);
  assert.equal((await onBoard(lapsing)).pledged_cents, 1500);
  const intentsBefore = fake.state.payment_intents.size;

  const swept = await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 15 * 86_400_000).toISOString() });
  assert.equal(swept.statusCode, 200);
  assert.equal(body<{ expired: number; released: number }>(swept).expired, 1);
  await fake.idle();

  const row = await pledgeRow(p.pledgeId);
  assert.equal(row.status, 'released');
  assert.equal(fake.state.payment_methods.get(pm)!.customer, null, 'card detached at Stripe');
  assert.equal(fake.state.payment_intents.size, intentsBefore, 'no charge was ever attempted');
  const f = await onBoard(lapsing);
  assert.equal(f.status, 'expired');
  assert.equal(f.pledged_cents, 0);
  assert.equal(f.collected_cents, 0);
});

test('declining releases pledges; a card saved after the close is released at once', async () => {
  const declining = await pricedItem(ctx, 'Declined later', 30);
  const a = await startPledge(declining, 500);
  await saveCard(a.session, 'ok');
  const late = await startPledge(declining, 600); // checkout open while the maintainer declines

  const res = await admin('POST', `/v1/items/${declining}/decline`, { reason: 'Out of scope' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual({ ...body<object>(res), declined: undefined }, { declined: undefined, released: 1, canceled: 1 });
  await fake.idle();
  assert.equal((await pledgeRow(a.pledgeId)).status, 'released');
  assert.equal((await pledgeRow(late.pledgeId)).status, 'canceled');
  assert.equal(fake.state.sessions.get(late.session)!.status, 'expired');
  assert.equal((await onBoard(declining)).status, 'declined');
});

test('a card saved after the request closed is released immediately (webhook race)', async () => {
  const racing = await pricedItem(ctx, 'Race', 30);
  const p = await startPledge(racing, 800);
  // The maintainer declines, but pretend Stripe had already completed this checkout: re-open it so the
  // fake lets us submit, then deliver the completion after the close.
  await admin('POST', `/v1/items/${racing}/decline`);
  await fake.idle();
  fake.state.sessions.get(p.session)!.status = 'open';
  await saveCard(p.session, 'ok');
  const row = await pledgeRow(p.pledgeId);
  assert.equal(row.status, 'released');
  assert.equal(row.last_error, 'closed_before_saved');
  assert.equal(fake.state.payment_methods.get(String(row.payment_method_ref))!.customer, null);
});

test('an unpaid pay link lapses after 7 days and is voided', async () => {
  const f2 = await pricedItem(ctx, 'Declined card', 10);
  const p = await startPledge(f2, 900);
  await saveCard(p.session, 'decline');
  await admin('POST', `/v1/items/${f2}/ship`, { url: 'https://example.com/changelog#v2' });
  await fake.idle();
  const row = await pledgeRow(p.pledgeId);
  assert.equal(row.status, 'action_required');
  assert.equal(row.last_error, 'card_declined');

  await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 8 * 86_400_000).toISOString() });
  const lapsed = await pledgeRow(p.pledgeId);
  assert.equal(lapsed.status, 'unpaid');
  assert.equal(fake.state.invoices.get(String(row.pay_link_ref))!.status, 'void');
  const b = await onBoard(f2);
  assert.equal(b.pledged_cents, 0);
  assert.equal(b.collected_cents, 0);
});

test('audit: every counted cent traces to a Stripe object with the same amount', async () => {
  const res = await owner('GET', '/v1/audit');
  const a = body<{ ok: boolean; problems: string[]; pledges: Record<string, string | number | null>[] }>(res);
  assert.deepEqual(a.problems, []);
  assert.equal(a.ok, true);
  for (const p of a.pledges) {
    if (p.status === 'collected') {
      const pi = fake.state.payment_intents.get(String(p.payment_ref));
      assert.ok(pi, `collected pledge ${p.id} → ${p.payment_ref} exists at Stripe`);
      assert.equal(pi!.amount, p.amount_cents);
      assert.equal(pi!.status, 'succeeded');
    }
    if (['active', 'charging', 'action_required'].includes(String(p.status))) {
      assert.ok(fake.state.payment_methods.get(String(p.payment_method_ref)));
    }
  }
});

test('a funder cancels their own pledge with the secret from their link; nothing is charged', async () => {
  const f = await pricedItem(ctx, 'Cancelable', 25);
  const p = await startPledge(f, 1200);
  await saveCard(p.session, 'ok', 'canceler@example.test');
  assert.equal((await onBoard(f)).pledged_cents, 1200);

  const wrong = await pub('POST', `/api/pledges/${p.pledgeId}/cancel`, { token: 'guess' });
  assert.equal(wrong.statusCode, 404);
  const ok = await pub('POST', `/api/pledges/${p.pledgeId}/cancel`, { token: p.token });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(body<{ result: string }>(ok).result, 'released');
  await fake.idle();
  const row = await pledgeRow(p.pledgeId);
  assert.equal(row.status, 'released');
  assert.equal(fake.state.payment_methods.get(String(row.payment_method_ref))!.customer, null, 'detached at Stripe');
  assert.equal((await onBoard(f)).pledged_cents, 0);

  const before = fake.state.payment_intents.size;
  await admin('POST', `/v1/items/${f}/ship`, { url: 'https://example.com/shipped' });
  await fake.idle();
  assert.equal(fake.state.payment_intents.size, before, 'shipping charged nobody');
});

test('extending a deadline: funders get a cancel link; a pledge moves only once its funder was told', async () => {
  const f = await pricedItem(ctx, 'Extended', 25, 30);
  const p = await startPledge(f, 800);
  await saveCard(p.session, 'ok', 'patient@example.test');
  const before = (await onBoard(f)).deadline_at!;
  const res = await admin('POST', `/v1/items/${f}/extend`, { days: 14 });
  assert.equal(res.statusCode, 200, res.body);
  const r = body<{ deadline_at: string; notified: number; awaiting_delivery: number }>(res);
  assert.equal(Date.parse(r.deadline_at) - Date.parse(before), 14 * 86_400_000);
  // No email provider configured: nothing was delivered, so the pledge keeps the deadline its
  // funder agreed to, and the notice waits in the outbox.
  assert.equal(r.notified, 0);
  assert.equal(r.awaiting_delivery, 1);
  assert.equal((await pledgeRow(p.pledgeId)).deadline_at, before);

  const notices = body<{ notices: { id: string; email: string; body: string }[] }>(await owner('GET', '/v1/notices')).notices;
  const mine = notices.find((n) => n.email === 'patient@example.test')!;
  assert.ok(mine, 'the notice waits in the outbox');
  assert.ok(mine.body.includes(`/pledge/manage?pledge=${p.pledgeId}&t=${p.token}`), 'with their one-click cancel link');

  // The maintainer sends it by hand and ticks it off: now the funder has been told, and the pledge moves.
  assert.equal((await owner('POST', `/v1/notices/${mine.id}/sent`)).statusCode, 200);
  assert.equal((await pledgeRow(p.pledgeId)).deadline_at, r.deadline_at);
  assert.ok(!body<{ notices: { id: string }[] }>(await owner('GET', '/v1/notices')).notices.some((n) => n.id === mine.id));
});

test('the maintainer audit never exposes funders’ cancel secrets', async () => {
  const res = await owner('GET', '/v1/audit');
  assert.ok(!res.body.includes('manage_token'));
});

test('sweeping again changes nothing', async () => {
  // The request still open from the extension test (30 + 14 days) expires now, releasing its pledge; nothing is charged.
  const res = await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 45 * 86_400_000).toISOString() });
  const r = body<{ expired: number; released: number; unpaid: number }>(res);
  assert.deepEqual([r.expired, r.released, r.unpaid], [1, 1, 0]);
  const again = await owner('POST', '/v1/sweep', { now: new Date(Date.now() + 45 * 86_400_000 + 60_000).toISOString() });
  assert.deepEqual(body(again), { expired: 0, released: 0, unpaid: 0, abandoned: 0, confirmed: 0, links: 0 });
});
