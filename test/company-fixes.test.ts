import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { approve, attachFakeStripe, body, createTestApp, maintainer, PROJECT_SLUG, roadmapItem, v1, type TestApp } from './helpers';
import type { FakeStripe } from '../src/dev/fake-stripe';

// The adversarial review's findings on company promises (F1–F7 and nits), against the fake Stripe.
// Setup steps that other tests already cover through the approval page (pricing, accepting,
// shipping) run on the engine directly here, so this file stays inside the approval rate limit;
// every step a finding is about goes through the real route, op or approval.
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

const owner = (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => maintainer(ctx, method, url, payload, 'owner');
let ips = 0;
const pub = (method: 'GET' | 'POST', url: string, payload?: object) => ctx.app.inject({ method, url, payload, remoteAddress: `10.8.${++ips >> 8}.${ips & 255}` });
const pledge = async (id: string) => {
  const { db } = await import('../src/db');
  return db.prepare('SELECT * FROM pledges WHERE id = ?').get(id) as Record<string, string | number | null>;
};
const invoicesFor = (pledgeId: string) => [...fake.state.invoices.values()].filter((i) => (i.metadata as Record<string, string>)?.pledge_id === pledgeId);
async function pricedItem(title: string, goalUsd: number) {
  const id = await roadmapItem(ctx, title);
  const { engine } = await import('../src/pledges');
  engine.acceptFeature(id, { goalCents: goalUsd * 100 });
  return id;
}
const acceptPromise = async (p: string) => (await import('../src/pledges')).engine.acceptCompanyPledge(p);

// ─── Review fixes (F1–F7 and nits) ───────────────────────────────────────────────────────────

const LEASE = 6 * 60_000; // past the engine's 5-minute retry lease
const devHook = (path: string, body?: Record<string, string>) =>
  fetch(`${fake.baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body ?? {}) });
async function acceptedOnShipped(title: string, o: { recognize?: boolean; taxValue?: string } = {}) {
  const id = await pricedItem(title, 1000);
  const res = await pub('POST', `/api/features/${id}/company-pledge`, { amount_cents: 30_000, name: 'Probe Co', email: 'billing@probe.test', po_number: 'PO-PROBE', recognize: o.recognize ?? false, ...(o.taxValue ? { tax_type: 'eu_vat', tax_value: o.taxValue } : {}) });
  assert.equal(res.statusCode, 200, res.body);
  const p = body<{ pledge_id: string; manage_url: string }>(res).pledge_id;
  acceptPromise(p);
  await (await import('../src/pledges')).engine.shipFeature(id, 'https://example.com/releases/f');
  return { id, p };
}
const sweepAt = (ms: number) => owner('POST', '/v1/sweep', { now: new Date(Date.now() + ms).toISOString() });

test('F1: the process stops after Stripe made the invoice; a retry days later (keys forgotten) resumes it: one invoice', async () => {
  const { p } = await acceptedOnShipped('Crash after the invoice');
  await devHook('/_dev/fail-next', { path: '/finalize' }); // Stripe made the draft; the finalize call never answers
  await sweepAt(2 * 3_600_000);
  let row = await pledge(p);
  assert.equal(row.status, 'invoicing');
  assert.ok(row.customer_ref && row.pay_link_ref, 'customer and invoice ids were recorded before the failure');
  assert.equal(invoicesFor(p).length, 1);
  await devHook('/_dev/forget-idempotency'); // more than 24 hours later
  await sweepAt(2 * 3_600_000 + 2 * 86_400_000);
  row = await pledge(p);
  assert.equal(row.status, 'invoiced');
  assert.equal(invoicesFor(p).length, 1, 'resumed the recorded invoice, never a second');
});

test('F1: the process stopped before recording anything; days later the search by pledge id finds the invoice: one invoice', async () => {
  const { p } = await acceptedOnShipped('Crash before recording');
  await sweepAt(2 * 3_600_000);
  assert.equal(invoicesFor(p).length, 1);
  // Rewind our own record to "claimed, nothing heard back" (the process died before writing), and let Stripe forget its keys.
  const { db } = await import('../src/db');
  db.prepare("UPDATE pledges SET status = 'invoicing', customer_ref = NULL, pay_link_ref = NULL, pay_link_url = NULL, charge_attempted_at = ? WHERE id = ?").run(new Date(Date.now() - 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z'), p);
  await devHook('/_dev/forget-idempotency');
  await sweepAt(3 * 86_400_000);
  const row = await pledge(p);
  assert.equal(row.status, 'invoiced');
  assert.equal(invoicesFor(p).length, 1, 'adopted through invoices.search, never a second');
  assert.equal(row.pay_link_ref, invoicesFor(p)[0].id);
});

test('F1: a paid invoice other than the recorded one is collected but flagged; a second payment is flagged; neither is silent', async () => {
  const { p } = await acceptedOnShipped('Two invoices');
  await sweepAt(2 * 3_600_000);
  const recorded = invoicesFor(p)[0];
  // A stray second invoice for the same pledge (as a pre-fix duplicate would be), paid by the company.
  const Stripe = (await import('stripe')).default;
  const stripe = new Stripe('sk_test_fixture', { host: '127.0.0.1', port: fake.port, protocol: 'http' });
  const stray = await stripe.invoices.create({ customer: String(recorded.customer), collection_method: 'send_invoice', days_until_due: 30, metadata: { pledge_id: p } });
  await stripe.invoiceItems.create({ customer: String(recorded.customer), invoice: stray.id!, amount: 30_000, currency: 'usd' });
  await stripe.invoices.finalizeInvoice(stray.id!);
  await fetch(`${fake.baseUrl}/invoice/${stray.id}/pay`, { method: 'POST' });
  await fake.idle();
  let row = await pledge(p);
  assert.equal(row.status, 'collected');
  assert.match(String(row.last_error), /^paid_different_invoice/);
  await fetch(`${fake.baseUrl}/invoice/${recorded.id}/pay`, { method: 'POST' });
  await fake.idle();
  row = await pledge(p);
  assert.match(String(row.last_error), /^paid_twice/);
  const audit = await owner('GET', '/v1/audit');
  assert.ok(JSON.parse(audit.body).problems.some((x: string) => x.includes(p) && x.includes('paid twice')), audit.body);
  const list = JSON.parse((await owner('GET', `/v1/projects/${PROJECT_SLUG}/company-promises`)).body).promises as { id: string; last_error: string }[];
  assert.match(list.find((x) => x.id === p)!.last_error, /^paid_twice/, 'the Money page shows it');
});

test('F2: a tax ID Stripe refuses doesn’t block the invoice: it goes out without it, and the maintainer is told', async () => {
  const { p } = await acceptedOnShipped('Refused tax ID', { taxValue: 'DE999999999' }); // the fake refuses this one
  await sweepAt(2 * 3_600_000);
  const row = await pledge(p);
  assert.equal(row.status, 'invoiced');
  assert.equal(row.last_error, 'warning: tax_id_rejected');
  assert.equal(invoicesFor(p).length, 1);
  assert.deepEqual(fake.state.customers.get(String(invoicesFor(p)[0].customer))!.tax_ids, []);
});

/** Make it as if the last invoice attempt was `ms` ago (the server's own clock decides "stuck"). */
async function lastAttemptAgo(p: string, ms: number) {
  const { db } = await import('../src/db');
  db.prepare('UPDATE pledges SET charge_attempted_at = ? WHERE id = ?').run(new Date(Date.now() - ms).toISOString().replace(/\.\d{3}Z$/, 'Z'), p);
}
async function stuckAfterRefusals(title: string) {
  const r = await acceptedOnShipped(title);
  let t = 2 * 3_600_000;
  for (let i = 0; i < 6; i++) {
    await devHook('/_dev/fail-next', { path: '/v1/customers' });
    await sweepAt((t += LEASE));
  }
  return { ...r, t };
}

test('F2: after the attempt limit a promise stops retrying, is flagged, and the maintainer can release it with the passkey', async () => {
  const { p, t } = await stuckAfterRefusals('Always refused');
  let row = await pledge(p);
  assert.equal(row.status, 'invoicing');
  assert.equal(Number(row.invoice_attempts), 6);
  assert.match(String(row.last_error), /^invoice_stuck/);
  await sweepAt(t + LEASE);
  assert.equal(Number((await pledge(p)).invoice_attempts), 6, 'no more hourly retries');
  const audit = JSON.parse((await owner('GET', '/v1/audit')).body);
  assert.ok(audit.problems.some((x: string) => x.includes(p) && x.includes('stuck')));
  // N1: right after an attempt, release is refused (an attempt may still be running).
  await lastAttemptAgo(p, 10_000);
  const early = await v1(ctx, 'POST', `/v1/pledges/${p}/resolve-stuck`, { action: 'release' });
  assert.equal(early.error ?? (early as { code?: string }).code ?? JSON.stringify(early).match(/attempt_in_flight/)?.[0], 'attempt_in_flight', JSON.stringify(early));
  await lastAttemptAgo(p, 3 * 60_000); // at the limit, a short wait is enough
  // The agent may ask; only the passkey releases it. Its result is a status and a code, nothing more (N5).
  const asked = await v1(ctx, 'POST', `/v1/pledges/${p}/resolve-stuck`, { action: 'release' });
  assert.equal(asked.approval?.tier, 'passkey');
  const done = await approve(ctx, asked.approval!.id);
  assert.equal(done.status, 'done');
  assert.deepEqual(Object.keys(done.result ?? {}).sort(), ['code', 'pledge_id', 'status']);
  row = await pledge(p);
  assert.equal(row.status, 'released');
  assert.equal(invoicesFor(p).length, 0);
});

test('N2/N3: a stuck promise’s tax ID is corrected; the next automatic attempt uses a fresh customer; old and new values are kept for the owner only', async () => {
  const { p, t } = await stuckAfterRefusals('Corrected');
  await lastAttemptAgo(p, 3 * 60_000);
  const agentTry = await v1(ctx, 'POST', `/v1/pledges/${p}/billing`, { taxType: 'eu_vat', taxValue: 'DE123456788' });
  assert.ok(agentTry.statusCode === 403 || agentTry.statusCode === 404, 'the agent never touches billing details');
  const fixed = await owner('POST', `/v1/pledges/${p}/billing`, { taxType: 'eu_vat', taxValue: 'DE 123 456 788' });
  assert.equal(fixed.statusCode, 200, fixed.body);
  // Nobody presses retry: the hourly sweep takes it (the count was reset with the correction).
  await lastAttemptAgo(p, LEASE);
  await sweepAt(t + 2 * LEASE);
  const row = await pledge(p);
  assert.equal(row.status, 'invoiced');
  assert.deepEqual(fake.state.customers.get(String(row.customer_ref))!.tax_ids, [{ type: 'eu_vat', value: 'DE123456788' }]);
  assert.equal(invoicesFor(p).length, 1);
  const list = JSON.parse((await owner('GET', `/v1/projects/${PROJECT_SLUG}/company-promises`)).body).promises as { id: string; changes: { field: string; new_value: string }[] }[];
  assert.deepEqual(list.find((x) => x.id === p)!.changes.map((c) => [c.field, c.new_value]), [['tax_id', 'eu_vat DE123456788']]);
  const decisions = JSON.stringify(await v1(ctx, 'GET', `/v1/projects/${PROJECT_SLUG}/decisions`));
  assert.ok(decisions.includes('company_billing_corrected') && !decisions.includes('DE123456788'), 'the decision log names the field, never the value');
});

test('N3: billing can only be corrected on a stuck promise; a new email needs an email provider, then the new address must confirm before anything is invoiced', async () => {
  const id = await pricedItem('Not stuck', 1000);
  const accepted = body<{ pledge_id: string }>(await pub('POST', `/api/features/${id}/company-pledge`, { amount_cents: 30_000, name: 'N Co', email: 'n@notstuck.test' })).pledge_id;
  await acceptPromise(accepted);
  const refused = await owner('POST', `/v1/pledges/${accepted}/billing`, { email: 'elsewhere@notstuck.test' });
  assert.equal(refused.statusCode, 409, 'an accepted, waiting promise can not be redirected');
  const { p } = await stuckAfterRefusals('Email change');
  await lastAttemptAgo(p, 3 * 60_000);
  const noProvider = await owner('POST', `/v1/pledges/${p}/billing`, { email: 'new@probe.test' });
  assert.match(noProvider.body, /email_provider_needed/);
  // With an email provider (its HTTP call stubbed here), the change waits for the new address.
  const realFetch = globalThis.fetch;
  const sentTo: string[] = [];
  process.env.RESEND_API_KEY = 'test-key';
  process.env.PLEDGE_EMAIL_FROM = 'board@example.test';
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).startsWith('https://api.resend.com')) {
      sentTo.push(...JSON.parse(String(init?.body)).to);
      return new Response('{}', { status: 200 });
    }
    return realFetch(url, init);
  }) as typeof fetch;
  try {
    const changed = await owner('POST', `/v1/pledges/${p}/billing`, { email: 'new@probe.test' });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.deepEqual(sentTo, ['new@probe.test'], 'the new address is asked to confirm');
    await lastAttemptAgo(p, LEASE);
    await sweepAt(3 * 3_600_000 + 20 * LEASE);
    let row = await pledge(p);
    assert.equal(row.status, 'invoicing');
    assert.equal(row.last_error, 'waiting_for_email_confirmation');
    assert.equal(invoicesFor(p).length, 0, 'nothing goes to an unconfirmed address');
    const { confirmToken } = await import('../src/pledges');
    await ctx.app.inject({ method: 'POST', url: '/pledge/company/confirm', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ pledge: p, t: confirmToken(p, 'new@probe.test') }).toString() });
    await lastAttemptAgo(p, LEASE);
    await sweepAt(3 * 3_600_000 + 30 * LEASE);
    row = await pledge(p);
    assert.equal(row.status, 'invoiced');
    assert.equal(fake.state.customers.get(String(row.customer_ref))!.email, 'new@probe.test');
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.RESEND_API_KEY;
    delete process.env.PLEDGE_EMAIL_FROM;
  }
});

test('N4: with Stripe search down, a first attempt still invoices; a retry days later with nothing recorded waits rather than risk a second invoice', async () => {
  await devHook('/_dev/search-down', { down: '1' });
  try {
    const { p } = await acceptedOnShipped('Search down, first attempt');
    await sweepAt(2 * 3_600_000);
    assert.equal((await pledge(p)).status, 'invoiced', 'a first attempt never needs search');
    const second = await acceptedOnShipped('Search down, later retry');
    await sweepAt(2 * 3_600_000);
    const { db } = await import('../src/db');
    // As if the first attempt stopped before recording anything, two days ago.
    db.prepare("UPDATE pledges SET status = 'invoicing', customer_ref = NULL, pay_link_ref = NULL, invoice_first_claim_at = ?, charge_attempted_at = ? WHERE id = ?").run(
      new Date(Date.now() - 2 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      new Date(Date.now() - 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      second.p,
    );
    await devHook('/_dev/forget-idempotency');
    await sweepAt(3 * 86_400_000);
    let row = await pledge(second.p);
    assert.equal(row.status, 'invoicing');
    assert.match(String(row.last_error), /search unavailable/);
    assert.equal(invoicesFor(second.p).length, 1, 'no second invoice');
    await devHook('/_dev/search-down', { down: '0' });
    await sweepAt(3 * 86_400_000 + LEASE);
    row = await pledge(second.p);
    assert.equal(row.status, 'invoiced');
    assert.equal(invoicesFor(second.p).length, 1, 'found by search once it is back: still one');
  } finally {
    await devHook('/_dev/search-down', { down: '0' });
  }
});

test('N6: a company may withdraw a promise stuck before any invoice was recorded, once no attempt is running', async () => {
  const id = await pricedItem('Withdraw stuck', 1000);
  const res = await pub('POST', `/api/features/${id}/company-pledge`, { amount_cents: 30_000, name: 'W Co', email: 'w@withdraw.test' });
  const b = body<{ pledge_id: string; manage_url: string }>(res);
  const token = new URL(b.manage_url).searchParams.get('t')!;
  acceptPromise(b.pledge_id);
  await (await import('../src/pledges')).engine.shipFeature(id, 'https://example.com/releases/w');
  await devHook('/_dev/fail-next', { path: '/v1/customers' });
  await sweepAt(2 * 3_600_000);
  assert.equal((await pledge(b.pledge_id)).status, 'invoicing');
  await lastAttemptAgo(b.pledge_id, 10_000);
  const tooSoon = await ctx.app.inject({ method: 'POST', url: `/api/pledges/${b.pledge_id}/cancel`, payload: { token } });
  assert.equal(body<{ error: string }>(tooSoon).error, 'too_late', 'not while an attempt may be running');
  await lastAttemptAgo(b.pledge_id, LEASE);
  const ok = await ctx.app.inject({ method: 'POST', url: `/api/pledges/${b.pledge_id}/cancel`, payload: { token } });
  assert.equal(body<{ result: string }>(ok).result, 'released');
  const row = await pledge(b.pledge_id);
  assert.equal(row.status, 'released');
  assert.equal(row.last_error, 'funder_canceled');
});

test('F3: the company’s own wording never reaches an agent as plain text, in approvals.get or approvals.list', async () => {
  const id = await pricedItem('Wording', 1000);
  const words = 'Acme Rocket Parts AG';
  const res = await pub('POST', `/api/features/${id}/company-pledge`, { amount_cents: 30_000, name: 'Wording Co', email: 'w@wording.test', recognize: true, recognition: words });
  const p = body<{ pledge_id: string }>(res).pledge_id;
  const asked = await v1(ctx, 'POST', `/v1/pledges/${p}/accept-company`, { recognition: words.slice(0, 60) }, ctx.owner);
  assert.equal(asked.statusCode, 202);
  for (const view of [await v1(ctx, 'GET', `/v1/approvals/${asked.approval!.id}`), await v1(ctx, 'GET', '/v1/approvals')]) {
    const text = JSON.stringify(view);
    assert.ok(text.includes(`{"untrusted":{"text":"${words}"`), 'present only as untrusted data');
    assert.ok(!text.replace(/\{"untrusted":\{"text":"[^"]*"/g, '').includes(words), `plain: ${text}`);
  }
  const { db } = await import('../src/db');
  db.prepare("UPDATE approvals SET status = 'withdrawn' WHERE id = ?").run(asked.approval!.id);
});

test('F4: opening the confirmation link (a GET, as mail scanners do) confirms nothing; pressing its button does', async () => {
  const id = await pricedItem('Confirm', 1000);
  const res = await pub('POST', `/api/features/${id}/company-pledge`, { amount_cents: 30_000, name: 'C Co', email: 'c@confirm.test' });
  const p = body<{ pledge_id: string }>(res).pledge_id;
  const { confirmToken } = await import('../src/pledges');
  const { db } = await import('../src/db');
  const confirmed = () => (db.prepare('SELECT email_confirmed_at AS c FROM billing_details WHERE pledge_id = ?').get(p) as { c: string | null }).c;
  const got = await ctx.app.inject({ method: 'GET', url: `/pledge/company/confirm?pledge=${p}&t=${encodeURIComponent(confirmToken(p, 'c@confirm.test'))}` });
  assert.equal(got.statusCode, 200);
  assert.match(got.body, /<form method="post"/);
  assert.equal(confirmed(), null, 'a GET changed nothing');
  const wrong = await ctx.app.inject({ method: 'POST', url: '/pledge/company/confirm', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ pledge: p, t: 'nope' }).toString() });
  assert.equal(wrong.statusCode, 400);
  assert.equal(confirmed(), null);
  const posted = await ctx.app.inject({ method: 'POST', url: '/pledge/company/confirm', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ pledge: p, t: confirmToken(p, 'c@confirm.test') }).toString() });
  assert.equal(posted.statusCode, 200);
  assert.match(String(confirmed()), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/, 'stored like every other time');
});

test('F6: editing an accepted item tells the accepted companies (with their withdraw link), never an unaccepted one', async () => {
  const id = await pricedItem('Edited', 1000);
  const promise = async (email: string) => body<{ pledge_id: string }>(await pub('POST', `/api/features/${id}/company-pledge`, { amount_cents: 30_000, name: 'E Co', email })).pledge_id;
  const yes = await promise('told@edit.test');
  const no = await promise('untold@edit.test');
  await acceptPromise(yes);
  const asked = await v1(ctx, 'POST', `/v1/items/${id}/edit-accepted`, { title: 'Edited, again' }, ctx.owner);
  assert.match(asked.approval?.effect ?? '', /its 1 funders are told/);
  assert.equal((await approve(ctx, asked.approval!.id)).status, 'done');
  const { db } = await import('../src/db');
  const notices = db.prepare('SELECT pledge_id, subject, body FROM notices WHERE pledge_id IN (?, ?)').all(yes, no) as { pledge_id: string; subject: string; body: string }[];
  assert.equal(notices.length, 1);
  assert.equal(notices[0].pledge_id, yes);
  assert.match(notices[0].subject, /after you promised/);
  assert.match(notices[0].body, /withdraw it before the invoice is sent/);
});

test('nit: a ship approval goes stale when another company promise is accepted after it was asked for', async () => {
  const id = await pricedItem('Stale ship', 1000);
  const p = body<{ pledge_id: string }>(await pub('POST', `/api/features/${id}/company-pledge`, { amount_cents: 30_000, name: 'S Co', email: 's@stale.test' })).pledge_id;
  const ship = await v1(ctx, 'POST', `/v1/items/${id}/ship`, { url: 'https://example.com/releases/s' });
  assert.match(ship.approval!.effect, /company promise you haven't accepted is released/);
  await acceptPromise(p);
  const decided = (await approve(ctx, ship.approval!.id)) as { error?: string };
  assert.equal(decided.error, 'changed_since_request', 'refused: the invoice count it showed is stale');
});

test('T2: a confirmation link is bound to the address it was sent to: an old link never confirms a corrected email', async () => {
  const id = await pricedItem('Bound link', 1000);
  const p = body<{ pledge_id: string }>(await pub('POST', `/api/features/${id}/company-pledge`, { amount_cents: 30_000, name: 'B Co', email: 'old@bound.test' })).pledge_id;
  const { confirmToken } = await import('../src/pledges');
  const { db } = await import('../src/db');
  const oldLink = confirmToken(p, 'old@bound.test');
  db.prepare('UPDATE billing_details SET email = ?, email_confirmed_at = NULL, email_change_pending = 1 WHERE pledge_id = ?').run('new@bound.test', p); // as a correction leaves it
  const post = (t: string) => ctx.app.inject({ method: 'POST', url: '/pledge/company/confirm', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ pledge: p, t }).toString() });
  const confirmed = () => (db.prepare('SELECT email_confirmed_at AS c, email_change_pending AS w FROM billing_details WHERE pledge_id = ?').get(p) as { c: string | null; w: number });
  assert.equal((await post(oldLink)).statusCode, 400, 'the link sent to the old address');
  assert.equal(confirmed().c, null);
  assert.equal(confirmed().w, 1);
  assert.equal((await post(confirmToken(p, 'new@bound.test'))).statusCode, 200, 'the link sent to the new address');
  assert.ok(confirmed().c);
  assert.equal(confirmed().w, 0);
  // And back: a link for the new address doesn't confirm once the address changes again.
  db.prepare('UPDATE billing_details SET email = ?, email_confirmed_at = NULL WHERE pledge_id = ?').run('third@bound.test', p);
  assert.equal((await post(confirmToken(p, 'new@bound.test'))).statusCode, 400);
});

test('a company promise and its billing details are recorded together, or not at all', async () => {
  const id = await pricedItem('Half recorded', 1000);
  const { db } = await import('../src/db');
  const rows = () => (db.prepare('SELECT COUNT(*) AS n FROM pledges WHERE feature_id = ?').get(id) as { n: number }).n;
  const post = () => pub('POST', `/api/features/${id}/company-pledge`, { amount_cents: 30_000, name: 'Half Co', email: 'h@half.test' });
  db.exec("CREATE TRIGGER fail_part_way BEFORE INSERT ON billing_details BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  try {
    assert.equal((await post()).statusCode, 500);
  } finally {
    db.exec('DROP TRIGGER fail_part_way');
  }
  assert.equal(rows(), 0, 'no promise nobody could ever invoice');
  assert.equal((await post()).statusCode, 200);
  assert.equal(rows(), 1);
});
