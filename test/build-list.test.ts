import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { approve, attachFakeStripe, body, createTestApp, PROJECT_SLUG, pricedItem, v1, type TestApp } from './helpers';
import type { FakeStripe } from '../src/dev/fake-stripe';

let ctx: TestApp;
let fake: FakeStripe;
before(async () => {
  ctx = await createTestApp({ funding: { shipUndoMinutes: 0, minimumPledgeCents: 500, maximumPledgeCents: 100_000 } });
  fake = await attachFakeStripe(ctx);
});
after(async () => {
  await fake.close();
  await ctx.close();
});

const page = async (url: string) => (await ctx.app.inject({ method: 'GET', url })).body;
const db = async () => (await import('../src/db')).db;
const config = async () => import('../src/pledges/config');
const revision = async () => (await v1(ctx, 'GET', `/v1/projects/${PROJECT_SLUG}/config`)).result.revision as number;
/** The agent proposes a funding change; the maintainer approves it with the passkey. */
async function fundingChange(changes: object): Promise<{ decided?: { status: string } }> {
  const out = await v1(ctx, 'POST', `/v1/projects/${PROJECT_SLUG}/config/funding`, { revision: await revision(), changes });
  return out.statusCode === 202 ? { decided: await approve(ctx, out.approval!.id) } : {};
}

// ─── Presets and limits (promise 6) ───────────────────────────────────────────────────────────

test('presets: a maintainer list must sit inside the bounds, whole dollars, ascending, four at most', async () => {
  const { fundingConfig } = await config();
  const base = { minimumPledgeCents: 500, maximumPledgeCents: 10_000 };
  assert.equal(fundingConfig(base).pledgePresetsCents, null, 'default: Upfund’s suggestions');
  assert.deepEqual(fundingConfig({ ...base, pledgePresetsCents: [500, 2000, 10_000] }).pledgePresetsCents, [500, 2000, 10_000], 'the bounds themselves are fine');
  assert.deepEqual(fundingConfig({ ...base, pledgePresetsCents: [] }).pledgePresetsCents, [], 'none');
  for (const bad of [[400], [10_100], [500, 500], [2000, 1000], [1050], [500, 1000, 2000, 3000, 4000], ['1000'], [-500], 1000]) {
    assert.throws(() => fundingConfig({ ...base, pledgePresetsCents: bad }), /funding\.pledgePresetsCents/, JSON.stringify(bad));
  }
});

test('presets: Upfund’s suggestions are trimmed to the bounds; the form starts on the middle one', async () => {
  const { pledgeChoices, startingAmountCents } = await config();
  const at = (min: number, max: number, presets: number[] | null = null) => pledgeChoices({ minimumPledgeCents: min, maximumPledgeCents: max, pledgePresetsCents: presets });
  assert.deepEqual(at(500, 100_000).presetsCents, [1000, 2500, 5000]);
  assert.equal(startingAmountCents(at(500, 100_000)), 2500);
  assert.deepEqual(at(3000, 100_000).presetsCents, [5000], 'below the smallest pledge: dropped');
  assert.deepEqual(at(500, 2000).presetsCents, [1000], 'above the largest: dropped');
  assert.deepEqual(at(6000, 9000).presetsCents, [], 'none fit: none shown');
  assert.equal(startingAmountCents(at(6000, 9000)), 6000, 'then the smallest pledge');
  assert.equal(startingAmountCents(at(550, 9000, [])), 600, 'whole dollars, never below the smallest pledge');
  // A stored list from before a bounds change is filtered again on the way to a page.
  assert.deepEqual(at(2000, 4000, [1000, 2500, 5000]).presetsCents, [2500]);
});

test('presets: the funding change is refused at once when it would put a preset outside the bounds', async () => {
  const out = await v1(ctx, 'POST', `/v1/projects/${PROJECT_SLUG}/config/funding`, { revision: await revision(), changes: { pledgePresetsCents: [200, 2500] } });
  assert.equal(out.statusCode, 400, JSON.stringify(out));
  assert.equal(out.error, 'invalid_funding_config');
  // Raising the smallest pledge above a stored preset is refused too, so the two can't drift apart.
  assert.equal((await fundingChange({ pledgePresetsCents: [1000, 3000] })).decided?.status, 'done');
  const raise = await v1(ctx, 'POST', `/v1/projects/${PROJECT_SLUG}/config/funding`, { revision: await revision(), changes: { minimumPledgeCents: 2000 } });
  assert.equal(raise.error, 'invalid_funding_config');
  assert.equal((await fundingChange({ pledgePresetsCents: null })).decided?.status, 'done', 'back to the suggestions');
});

test('an unknown funding or voting setting is refused at once, never stored', async () => {
  for (const section of ['funding', 'voting']) {
    const out = await v1(ctx, 'POST', `/v1/projects/${PROJECT_SLUG}/config/${section}`, { revision: await revision(), changes: { minimumPlegdeCents: 700 } });
    assert.deepEqual([out.statusCode, out.error, out.field], [400, `invalid_${section}_config`, `${section}.minimumPlegdeCents (unknown setting)`], JSON.stringify(out));
  }
});

test('presets on the board: buttons that only fill the box, inside the bounds; the box carries the bounds', async () => {
  const id = await pricedItem(ctx, 'Export to CSV', 200);
  assert.equal((await fundingChange({ pledgePresetsCents: [500, 2000, 4000] })).decided?.status, 'done');
  const html = await page(`/p/${PROJECT_SLUG}`);
  const form = new RegExp(`<form class="pledge" data-id="${id}">([\\s\\S]*?)</form>`).exec(html)![1];
  assert.deepEqual([...form.matchAll(/data-dollars="(\d+)"/g)].map((m) => m[1]), ['5', '20', '40']);
  assert.equal([...form.matchAll(/<button type="button" class="secondary upf-preset"/g)].length, 3, 'type=button: a preset never submits');
  assert.match(form, /data-dollars="20" aria-pressed="true"/, 'the middle one is picked');
  assert.match(form, /name="amount" min="5" max="1000" step="1" value="20"/, 'the board’s bounds, not a fixed 1–1000');
  // The item page and the board's JSON agree.
  assert.match(await page(`/r/${id}`), /data-dollars="40"/);
  const j = body<{ funding: { amounts: { min_cents: number; max_cents: number; presets_cents: number[] } } }>(await ctx.app.inject({ method: 'GET', url: `/api/projects/${PROJECT_SLUG}` }));
  assert.deepEqual(j.funding.amounts, { min_cents: 500, max_cents: 100_000, presets_cents: [500, 2000, 4000] });
  // Whatever a page says, the server checks the amount (promise 6).
  for (const cents of [400, 100_100]) {
    const r = await ctx.app.inject({ method: 'POST', url: `/api/features/${id}/pledge`, payload: { amount_cents: cents }, remoteAddress: '10.9.0.1' });
    assert.equal(body<{ error: string }>(r).error, 'amount_out_of_range', String(cents));
  }
  // A pledge link from an agent can't widen them either: its amount is dropped, the presets stay.
  const review = await page(`/r/${id}/pledge?amount=5000&note=x`);
  assert.doesNotMatch(review, /name="amount"[^>]*value=/);
  assert.match(review, /name="amount" min="5" max="1000"/);
  assert.equal([...review.matchAll(/aria-pressed="true"/g)].length, 0, 'nothing picked for the human');
  assert.equal((await fundingChange({ pledgePresetsCents: null })).decided?.status, 'done');
});

// ─── Split the price ──────────────────────────────────────────────────────────────────────────

test('split the price: arithmetic on the goal and the real pledged total, nothing when there is no goal', async () => {
  const { splitLine } = await import('../src/render/pages');
  const { messages } = await import('../src/render/messages');
  const m = messages();
  const c = { minCents: 500, maxCents: 100_000, presetsCents: [1000, 2500, 5000] };
  const item = (goal: number | null, pledged: number, open = true) => ({ goal_cents: goal, pledged_cents: pledged, collected_cents: 0, pledges_open: open });
  assert.equal(splitLine(item(20_000, 0), c, m), 'Split the price: 8 people at $25 covers the $200.');
  assert.equal(splitLine(item(20_000, 7500), c, m), 'Split the price: 5 more people at $25 covers the rest ($125).');
  assert.equal(splitLine(item(20_000, 19_000), c, m), 'Split the price: one more pledge of $25 covers the rest ($10).');
  assert.equal(splitLine(item(2000, 0), c, m), 'Split the price: one pledge of $25 covers the $20.');
  assert.equal(splitLine(item(20_100, 0), c, m), 'Split the price: 9 people at $25 covers the $201.', 'rounds people up, never down');
  assert.equal(splitLine(item(20_000, 20_000), c, m), null, 'fully pledged: the money line says so');
  assert.equal(splitLine(item(null, 0), c, m), null, 'no goal: nothing');
  assert.equal(splitLine(item(20_000, 0, false), c, m), null, 'not taking pledges: nothing');
  assert.equal(splitLine(item(20_000, 0), { ...c, presetsCents: [] }, m), 'Split the price: 40 people at $5 covers the $200.', 'no presets: the smallest pledge');
});

test('split the price on the board counts only saved pledges, from the records', async () => {
  const id = await pricedItem(ctx, 'Dark mode', 200);
  const d = await db();
  const add = (cents: number, status: string, pm: string | null) =>
    d
      .prepare("INSERT INTO pledges (id, feature_id, amount_cents, status, rail, livemode, consent_text, deadline_at, payment_method_ref) VALUES (?, ?, ?, ?, 'stripe', 0, 'x', '2099-01-01T00:00:00Z', ?)")
      .run(crypto.randomUUID(), id, cents, status, pm);
  add(2500, 'active', 'pm_1');
  add(5000, 'active', 'pm_2');
  add(9900, 'pending', null); // checkout not finished: not money
  add(9900, 'released', 'pm_3'); // canceled by its funder: not money
  const card = new RegExp(`data-id="${id}"[\\s\\S]*?</li>`).exec(await page(`/p/${PROJECT_SLUG}`))![0];
  assert.match(card, /\$75 pledged of \$200 · 2 people/);
  assert.match(card, /Split the price: 5 more people at \$25 covers the rest \(\$125\)\./);
});

// ─── The delivery track record ────────────────────────────────────────────────────────────────

/** A second project, so the record's numbers are this test's alone. */
async function recordProject() {
  const d = await db();
  const projectId = crypto.randomUUID();
  d.prepare('INSERT INTO projects (id, slug, name, funding) VALUES (?, ?, ?, ?)').run(projectId, 'record-board', 'Record Board', JSON.stringify({ shipUndoMinutes: 0 }));
  const item = (o: { status: string; accepted?: string | null; shipped?: string | null; url?: string | null; hidden?: number }) => {
    const id = crypto.randomUUID();
    d.prepare('INSERT INTO features (id, project_id, title, status, source, goal_cents, accepted_at, shipped_at, ship_url, hidden) VALUES (?, ?, ?, ?, ?, 10000, ?, ?, ?, ?)').run(
      id,
      projectId,
      `Item ${id.slice(0, 4)}`,
      o.status,
      'maintainer',
      o.accepted === undefined ? '2026-01-01T00:00:00Z' : o.accepted,
      o.shipped ?? null,
      o.url ?? (o.status === 'shipped' ? 'https://example.org/release' : null),
      o.hidden ?? 0,
    );
    return id;
  };
  const pledge = (featureId: string, status: string, o: { pm?: string | null; live?: number; lastError?: string | null; charged?: string | null } = {}) =>
    d
      .prepare(
        "INSERT INTO pledges (id, feature_id, amount_cents, status, rail, livemode, consent_text, deadline_at, payment_method_ref, last_error, charge_attempted_at) VALUES (?, ?, 2500, ?, 'stripe', ?, 'x', '2099-01-01T00:00:00Z', ?, ?, ?)",
      )
      .run(crypto.randomUUID(), featureId, status, o.live ?? 0, o.pm === undefined ? 'pm_x' : o.pm, o.lastError ?? null, o.charged ?? null);
  return { projectId, item, pledge };
}

test('track record: nothing at all until a funded item has an outcome', async () => {
  const { trackRecord } = await import('../src/pledges/track-record');
  const r = await recordProject();
  assert.equal(trackRecord(r.projectId, 0), null, 'a new board');
  const open = r.item({ status: 'accepted' });
  r.pledge(open, 'active');
  r.item({ status: 'shipped', shipped: '2026-01-05T00:00:00Z' }); // shipped, but nobody pledged: not funded
  const canceled = r.item({ status: 'declined' });
  r.pledge(canceled, 'released', { lastError: 'funder_canceled' }); // its only funder canceled: not funded
  r.pledge(r.item({ status: 'expired' }), 'canceled', { pm: null }); // checkout never finished
  assert.equal(trackRecord(r.projectId, 0), null, 'open, unfunded or never-saved: still nothing');
  assert.doesNotMatch(await page('/p/record-board'), /Track record/, 'no zeros dressed up as a record');
  const out = await v1(ctx, 'GET', '/v1/projects/record-board/track-record', undefined, {});
  assert.deepEqual(out.result, { project: 'record-board', record: null }, 'public, and null');
  (await db()).prepare("UPDATE projects SET slug = 'record-board-empty' WHERE id = ?").run(r.projectId);
});

test('track record: exact counts and median from the board’s own records; hidden items count', async () => {
  const { trackRecord } = await import('../src/pledges/track-record');
  const r = await recordProject();
  // Shipped after 10, 20 and 31 days (one of them hidden since: it still counts) → median 20.
  for (const [days, hidden] of [[10, 0], [20, 1], [31, 0]] as const) {
    const id = r.item({ status: 'shipped', accepted: '2026-01-01T00:00:00Z', shipped: new Date(Date.parse('2026-01-01T00:00:00Z') + days * 86_400_000 + 3_600_000).toISOString(), hidden });
    r.pledge(id, 'collected', { charged: '2026-03-01T00:00:00Z' });
  }
  r.pledge(r.item({ status: 'declined' }), 'released');
  const expired = r.item({ status: 'expired' });
  r.pledge(expired, 'released');
  r.pledge(expired, 'released');
  r.pledge(r.item({ status: 'accepted' }), 'active'); // still open: not counted either way
  r.pledge(r.item({ status: 'shipping', shipped: '2026-02-01T00:00:00Z', url: 'https://example.org/r' }), 'active'); // in its undo window
  r.pledge(r.item({ status: 'declined' }), 'released', { live: 1 }); // the other mode: the board shows test money here

  const rec = trackRecord(r.projectId, 0)!;
  assert.deepEqual({ ...rec, line: undefined }, { funded: 5, shipped: 3, released: 2, declined: 1, expired: 1, median_days_to_ship: 20, charged_without_ship_link: 0, line: undefined });
  assert.equal(rec.line, 'Shipped 3 of 5 funded items · median 20 days from opening pledges to shipping · 0 pledges charged without a ship link');
  assert.match(await page('/p/record-board'), /Track record<\/span> Shipped 3 of 5 funded items · median 20 days/);
  // The same through the op (REST here; the CLI and MCP are generated from it).
  assert.equal((await v1(ctx, 'GET', '/v1/projects/record-board/track-record', undefined, {})).result.record.line, rec.line);
  assert.equal(body<{ track_record: { funded: number } }>(await ctx.app.inject({ method: 'GET', url: '/api/projects/record-board' })).track_record.funded, 5);

  // Computed, not assumed: a charge on an item that didn't ship shows up.
  const bad = r.item({ status: 'declined' });
  r.pledge(bad, 'collected', { charged: '2026-03-02T00:00:00Z' });
  const after = trackRecord(r.projectId, 0)!;
  assert.equal(after.charged_without_ship_link, 1);
  assert.equal(after.funded, 6);
  assert.match(after.line, /1 pledge charged without a ship link$/);
  (await db()).prepare("UPDATE projects SET slug = 'record-board-full' WHERE id = ?").run(r.projectId);
});

test('track record: one funded item, singular words, median of an even count rounds', async () => {
  const { recordLine, median } = await import('../src/pledges/track-record');
  assert.equal(median([3, 8]), 6);
  assert.equal(median([1, 2, 3, 40]), 3);
  assert.equal(median([]), null);
  assert.equal(recordLine({ funded: 1, shipped: 1, released: 0, declined: 0, expired: 0, median_days_to_ship: 1, charged_without_ship_link: 0 }), 'Shipped 1 of 1 funded item · median 1 day from opening pledges to shipping · 0 pledges charged without a ship link');
  assert.equal(recordLine({ funded: 2, shipped: 0, released: 2, declined: 2, expired: 0, median_days_to_ship: null, charged_without_ship_link: 0 }), 'Shipped 0 of 2 funded items · 0 pledges charged without a ship link');
  assert.equal(recordLine({ funded: 1, shipped: 1, released: 0, declined: 0, expired: 0, median_days_to_ship: 0, charged_without_ship_link: 0 }), 'Shipped 1 of 1 funded item · median under a day from opening pledges to shipping · 0 pledges charged without a ship link');
});

test('track record over the real loop: a pledge saved at the fake Stripe, shipped and charged, counts once', async () => {
  const { trackRecord } = await import('../src/pledges/track-record');
  const { engine } = await import('../src/pledges');
  const id = await pricedItem(ctx, 'Real loop', 30);
  const start = await ctx.app.inject({ method: 'POST', url: `/api/features/${id}/pledge`, payload: { amount_cents: 3000 }, remoteAddress: '10.9.0.2' });
  const session = body<{ checkout_url: string }>(start).checkout_url.split('/checkout/')[1];
  const saved = await fetch(`${fake.baseUrl}/checkout/${session}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: 'backer@example.test', behavior: 'ok', action: 'save' }), redirect: 'manual' });
  assert.equal(saved.status, 303);
  await fake.idle();
  const before = trackRecord(ctx.projectId, engine.liveNow());
  const ship = await v1(ctx, 'POST', `/v1/items/${id}/ship`, { url: 'https://example.org/releases/1' });
  assert.equal((await approve(ctx, ship.approval!.id)).status, 'done');
  await fake.idle();
  const rec = trackRecord(ctx.projectId, engine.liveNow())!;
  assert.equal(rec.shipped, (before?.shipped ?? 0) + 1);
  assert.equal(rec.charged_without_ship_link, 0);
  const pledge = (await db()).prepare('SELECT status FROM pledges WHERE feature_id = ?').get(id) as { status: string };
  assert.equal(pledge.status, 'collected', 'it really was charged, on ship');
});

// ─── Thank the builder ────────────────────────────────────────────────────────────────────────

test('thank link: https only, public hosts only, no credentials or ports; GitHub only for Sponsors', async () => {
  const { thanksUrl, thanksLabel } = await config();
  for (const ok of ['https://github.com/sponsors/some-builder', 'https://ko-fi.com/somebuilder', 'https://opencollective.com/thing', 'https://builder-site.dev/support']) assert.equal(thanksUrl(ok), new URL(ok).href, ok);
  const bad = [
    'http://ko-fi.com/x',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'ftp://ko-fi.com/x',
    'ko-fi.com/x',
    'https://localhost/x',
    'https://127.0.0.1/x',
    'https://[::1]/x',
    'https://intranet/x',
    'https://pay.internal/x',
    'https://user:pw@ko-fi.com/x',
    'https://ko-fi.com:8443/x',
    'https://github.com/some-builder/repo',
    'https://github.com/login?return_to=/sponsors/x',
    '',
    ' ',
    `https://ko-fi.com/${'a'.repeat(300)}`,
  ];
  for (const b of bad) assert.throws(() => thanksUrl(b), /thanks_url_/, b);
  assert.deepEqual(thanksLabel('https://ko-fi.com/x'), { service: 'Ko-fi', host: 'ko-fi.com' });
  assert.deepEqual(thanksLabel('https://www.buymeacoffee.com/x'), { service: 'Buy Me a Coffee', host: 'buymeacoffee.com' });
  assert.deepEqual(thanksLabel('https://builder-site.dev/support'), { service: null, host: 'builder-site.dev' });
});

test('thank link: only the maintainer’s passkey approval sets it; the agent only asks; bad links fail at once', async () => {
  const id = await pricedItem(ctx, 'Plugin API', 50);
  const row = async () => (await db()).prepare('SELECT thanks_url FROM features WHERE id = ?').get(id) as { thanks_url: string | null };
  // Not shipped yet: refused at once, nothing parked.
  const early = await v1(ctx, 'POST', `/v1/items/${id}/thank-link`, { url: 'https://ko-fi.com/somebuilder' });
  assert.equal(early.statusCode, 409, JSON.stringify(early));
  assert.equal(early.error, 'not_shipped');
  const ship = await v1(ctx, 'POST', `/v1/items/${id}/ship`, { url: 'https://example.org/releases/2' });
  assert.equal((await approve(ctx, ship.approval!.id)).status, 'done');

  for (const bad of ['javascript:alert(1)', 'http://ko-fi.com/x', 'https://127.0.0.1/x']) {
    const r = await v1(ctx, 'POST', `/v1/items/${id}/thank-link`, { url: bad });
    assert.equal(r.statusCode, 400, bad);
    assert.match(String(r.error), /^thanks_url_/, bad);
  }
  // The agent asks: a passkey approval, naming where it sends people.
  const asked = await v1(ctx, 'POST', `/v1/items/${id}/thank-link`, { url: 'https://ko-fi.com/somebuilder' });
  assert.equal(asked.statusCode, 202);
  assert.equal(asked.approval!.tier, 'passkey');
  assert.match(asked.approval!.effect, /ko-fi\.com/);
  assert.equal((await row()).thanks_url, null, 'nothing until approved');
  assert.doesNotMatch(await page(`/r/${id}`), /class="upf-thanks"/);
  // The maintainer's own click parks too: the passkey is the approval.
  const own = await v1(ctx, 'POST', `/v1/items/${id}/thank-link`, { url: 'https://ko-fi.com/somebuilder' }, ctx.owner);
  assert.equal(own.statusCode, 202);
  assert.equal((await approve(ctx, asked.approval!.id)).status, 'done');
  assert.equal((await row()).thanks_url, 'https://ko-fi.com/somebuilder');

  const html = await page(`/r/${id}`);
  assert.match(html, /<a class="upf-button secondary" href="https:\/\/ko-fi.com\/somebuilder" rel="noopener noreferrer nofollow" target="_blank">Thank the builder<\/a> <span class="upf-muted small">on Ko-fi · ko-fi.com<\/span>/);
  assert.match(await page(`/p/${PROJECT_SLUG}`), /href="https:\/\/ko-fi.com\/somebuilder"/, 'on the board too');

  // Taken off the same way.
  const off = await v1(ctx, 'POST', `/v1/items/${id}/thank-link`, { url: '' });
  assert.equal(off.statusCode, 202);
  assert.equal((await approve(ctx, off.approval!.id)).status, 'done');
  assert.equal((await row()).thanks_url, null);

  // Belt and braces: a bad value written around the queue is still never rendered as a link.
  (await db()).prepare("UPDATE features SET thanks_url = 'javascript:alert(1)' WHERE id = ?").run(id);
  assert.doesNotMatch(await page(`/r/${id}`), /class="upf-thanks"|javascript:/);
  (await db()).prepare("UPDATE features SET thanks_url = 'http://ko-fi.com/x' WHERE id = ?").run(id);
  assert.doesNotMatch(await page(`/r/${id}`), /class="upf-thanks"/, 'http is never shown either');
  (await db()).prepare('UPDATE features SET thanks_url = NULL WHERE id = ?').run(id);
});

test('thank link: only the approvals queue writes it (no stranger text, sync or route can)', () => {
  const src = resolve(import.meta.dirname, '..', 'src');
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
  const writers = files(src).filter((f) => /thanks_url\s*=\s*\?/.test(readFileSync(f, 'utf8')));
  assert.deepEqual(writers.map((f) => f.slice(src.length + 1).split(sep).join('/')), ['approvals/money-ops.ts']);
});

// ─── Registry parity for the new ops ──────────────────────────────────────────────────────────

test('the new ops: one definition each, generated into REST, the CLI and MCP, with the right tier', async () => {
  const { opByName } = await import('../src/registry/catalog');
  const { generatedInto, cliWords, mcpName } = await import('../src/registry/op');
  const record = opByName('board.trackRecord')!;
  assert.deepEqual([record.scope, record.approval, record.verb], ['public', 'none', 'read']);
  assert.deepEqual([...generatedInto(record)], ['rest', 'cli', 'mcp']);
  assert.deepEqual([cliWords(record.name), mcpName(record.name)], [['board', 'track-record'], 'board_trackRecord']);
  const thank = opByName('items.thankLink')!;
  assert.deepEqual([thank.scope, thank.approval, thank.approvable?.name], ['money', 'passkey', 'items.thankLink']);
  assert.deepEqual([...generatedInto(thank)], ['rest', 'cli', 'mcp']);
  // The MCP server lists them (the parity test covers the admin side).
  const listed = body<{ ops: { name: string }[] }>(await ctx.app.inject({ method: 'GET', url: '/v1/ops' })).ops.map((o) => o.name);
  for (const n of ['board.trackRecord', 'items.thankLink']) assert.ok(listed.includes(n), n);
});
