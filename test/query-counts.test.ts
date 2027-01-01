import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { StatementSync } from 'node:sqlite';
import { createTestApp, newRequest, type TestApp } from './helpers';

// Reads that run on every webhook, every sweep or every look at an owner screen ask the database the
// same number of questions however many rows there are. Counted, not timed, so a busy machine can't
// make this fail; the answers are checked too.
let ctx: TestApp;
let queries = 0;
before(async () => {
  ctx = await createTestApp();
  for (const m of ['get', 'all', 'run'] as const) {
    const real = StatementSync.prototype[m] as (...a: unknown[]) => unknown;
    (StatementSync.prototype as unknown as Record<string, unknown>)[m] = function (this: StatementSync, ...a: unknown[]) {
      queries++;
      return real.apply(this, a);
    };
  }
});
after(() => ctx.close());

const count = <R>(fn: () => R) => {
  queries = 0;
  const out = fn();
  return { out, n: queries };
};
const db = async () => (await import('../src/db')).db;
async function pledge(featureId: string, o: Record<string, string | number | null>) {
  const row: Record<string, string | number | null> = { id: crypto.randomUUID(), feature_id: featureId, amount_cents: 1000, status: 'active', rail: 'stripe', consent_text: 'ok', deadline_at: '2099-01-01T00:00:00Z', payment_method_ref: 'pm', checkout_ref: 'cs', ...o };
  (await db()).prepare(`INSERT INTO pledges (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  return String(row.id);
}

test('company promises: a fixed number of queries; each company’s history, its corrections and a stuck promise', async () => {
  const { companyList } = await import('../src/pledges/company');
  const d = await db();
  const [open, shipped] = [await newRequest(ctx, 'Open'), await newRequest(ctx, 'Shipped')];
  d.prepare("UPDATE features SET status = 'shipped' WHERE id = ?").run(shipped);
  const promise = async (status: string, email: string, on = open) => {
    const id = await pledge(on, { status, collect_by: 'invoice', payment_method_ref: null });
    d.prepare("INSERT INTO billing_details (pledge_id, legal_name, email) VALUES (?, 'Co', ?)").run(id, email);
    return id;
  };
  const waiting = await promise('promised', 'Acme@example.test');
  await promise('collected', 'acme@example.test');
  await promise('collected', 'ACME@example.test');
  await promise('unpaid', 'acme@example.test');
  const stuck = await promise('promised', 'other@example.test', shipped);
  d.prepare("INSERT INTO billing_changes (id, pledge_id, field, old_value, new_value) VALUES ('c1', ?, 'email', 'a', 'b')").run(stuck);
  const few = count(() => companyList(ctx.projectId));
  const at = (id: string) => few.out.find((r) => r.id === id)!;
  assert.deepEqual([at(waiting).history, at(waiting).stuck, at(waiting).changes], [{ paid: 2, unpaid: 1 }, false, []], 'an address counts as one company whatever its case');
  assert.deepEqual([at(stuck).history, at(stuck).stuck, at(stuck).changes.length], [{ paid: 0, unpaid: 0 }, true, 1]);
  assert.ok(!('email_key' in at(stuck)) && !('feature_status' in at(stuck)), 'nothing extra in the answer');
  for (let n = 0; n < 30; n++) await promise('promised', `c${n}@example.test`);
  assert.equal(count(() => companyList(ctx.projectId)).n, few.n);
});

test('approvals, the audit and a sweep with nothing due: no query per row', async () => {
  const { list, propose } = await import('../src/approvals');
  const { audit, engine } = await import('../src/pledges');
  const d = await db();
  const priced = async (n: number) => {
    const id = await newRequest(ctx, `Priced ${n}`);
    d.prepare("UPDATE features SET status = 'accepted', source = 'maintainer', goal_cents = 5000, accepted_at = '2026-01-01T00:00:00Z', deadline_at = '2099-01-01T00:00:00Z' WHERE id = ?").run(id);
    propose('items.decline', { id, reason: 'x' }, 'agent', new Date(), 'agent');
    return id;
  };
  const one = await priced(0);
  await pledge(one, {});
  const sweep = async () => {
    queries = 0;
    await engine.sweep();
    return queries;
  };
  const few = [count(() => list({ status: 'pending' })).n, count(() => audit()).n, await sweep()];
  for (let n = 1; n < 20; n++) await priced(n);
  for (let n = 0; n < 40; n++) await pledge(one, {});
  const many = count(() => list({ status: 'pending' }));
  assert.equal(many.out.length, 20);
  assert.ok(many.out.every((a) => a.project === ctx.projectSlug && a.op === 'items.decline'));
  assert.equal(many.n, few[0], 'approvals');
  const a = count(() => audit());
  assert.equal(a.n, few[1], 'audit');
  assert.equal(a.out.features.find((f) => f.feature_id === one)!.pledged_cents, 41_000);
  // The two loops over a pledge's item: only a pledge whose own deadline passed needs its item read.
  const grew = (await sweep()) - few[2];
  assert.ok(grew <= 1, `the sweep asked ${grew} more questions for 40 more pledges`);
  await pledge(await (async () => (d.prepare("SELECT id FROM features WHERE status = 'shipped' LIMIT 1").get() as { id: string }).id)(), {});
  assert.ok(audit().problems.some((p) => /still active on a shipped request/.test(p)));
});

test('the status comments of a project’s issues are read together, and say what they said one by one', async () => {
  const d = await db();
  const { linkedItems } = await import('../src/render/data');
  const { statusCommentPayload } = await import('../src/registry/vetted');
  const ids: string[] = [];
  const link = async (patch: string) => {
    const id = await newRequest(ctx, `Linked ${ids.length}`);
    d.exec(`UPDATE features SET ${patch} WHERE id = '${id}'`);
    d.prepare("INSERT INTO tracker_links (id, tracker, repo, number, project_id, feature_id, direction, state, labelled, updated_at, created_at) VALUES (?, 'github', 'o/r', ?, ?, ?, 'imported', 'open', 1, 'x', 'x')").run(crypto.randomUUID(), ids.length + 1, ctx.projectId, id);
    ids.push(id);
    return id;
  };
  const gone = [await link('hidden = 1'), await link("held_reasons = 'private_repo'"), await link(`merged_into = '${ctx.featureId}', status = 'merged'`)];
  for (const p of ["status = 'staged', interest_count = 7", "status = 'roadmap'", "status = 'accepted', goal_cents = 5000, deadline_at = '2099-01-01T00:00:00Z'", "status = 'shipped'", "status = 'declined'", "status = 'expired'", "archived_at = '2026-01-01T00:00:00Z'"]) await link(p);
  await pledge(ids[5], {});
  const few = count(() => linkedItems(ctx.projectId));
  assert.ok(gone.every((id) => !few.out.has(id)), 'hidden, held and merged ones go the long way round');
  const shown = ids.filter((id) => few.out.has(id));
  assert.equal(shown.length, 7, 'every other one, the archived included');
  for (const id of shown) assert.deepEqual(statusCommentPayload(id, 'https://b.test', few.out.get(id)), statusCommentPayload(id, 'https://b.test'), id);
  assert.match(statusCommentPayload(ids[5], 'https://b.test', few.out.get(ids[5]))!.body, /\$10 of \$50 pledged/);
  for (let n = 0; n < 20; n++) await link("status = 'staged'");
  const again = () => count(() => linkedItems(ctx.projectId)).n;
  again(); // gives the new ones their numbers, once
  const many = again();
  for (let n = 0; n < 20; n++) await link("status = 'staged'");
  again();
  assert.equal(again(), many);
});

test('the daily cap on checkouts and a webhook’s payment id are looked up by index', async () => {
  const d = await db();
  for (const where of ["start_network = 'x' AND created_at >= 'y'", "payment_ref = 'x'"]) {
    const plan = (d.prepare(`EXPLAIN QUERY PLAN SELECT * FROM pledges WHERE ${where}`).all() as { detail: string }[]).map((r) => r.detail).join('; ');
    assert.match(plan, /USING INDEX/, where);
  }
});

test('one item’s related links are the ones the whole board’s map has', async () => {
  const { relatedMap, relatedOf } = await import('../src/duplicates');
  const made = [];
  for (const t of ['Export notes to PDF', 'PDF export of notes', 'Export a note as PDF', 'Dark theme', 'Theme: dark colours']) made.push(await newRequest(ctx, t));
  const alone = new Map(made.map((id) => [id, relatedOf(ctx.projectId, id)]));
  const map = relatedMap(ctx.projectId);
  for (const id of made) assert.deepEqual(alone.get(id), map[id] ?? []);
  assert.ok(map[made[0]].length, 'there are some');
});

test('who is building what: a fixed number of queries however many claims, each with its own item, pull request and suggestion', async () => {
  const d = await db();
  const { listClaims } = await import('../src/github/claims');
  d.prepare("INSERT INTO tracker_repos (project_id, tracker, repo, created_at) VALUES (?, 'github', 'o/r', 'x') ON CONFLICT (project_id) DO NOTHING").run(ctx.projectId);
  d.prepare('UPDATE projects SET trust = ? WHERE id = ?').run(JSON.stringify({ enabled: true }), ctx.projectId);
  d.prepare("INSERT INTO trust_people (project_id, login, handle, ring, weight, path, computed_at) VALUES (?, 'known', 'Known', 1, 1, '[]', 'x')").run(ctx.projectId);
  const claim = async (login: string, state: string, pull: number | null) => {
    const feature = await newRequest(ctx, `Claimed by ${login}`);
    d.prepare('UPDATE features SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM features) WHERE id = ?').run(feature);
    const id = crypto.randomUUID();
    d.prepare("INSERT INTO claims (id, project_id, feature_id, login, state, via, pull_number, claimed_at, expires_at, hold_until) VALUES (?, ?, ?, ?, ?, 'comment', ?, '2026-01-01T00:00:00Z', '2099-01-01T00:00:00Z', '2099-01-01T00:00:00Z')").run(id, ctx.projectId, feature, login, state, pull);
    return { id, feature };
  };
  const [built, known] = [await claim('Newcomer', 'built', 7), await claim('Known', 'built', 8)];
  const few = count(() => listClaims(ctx.projectId));
  const at = (id: string) => few.out.find((c) => c.id === id)!;
  const number = (d.prepare('SELECT number FROM features WHERE id = ?').get(built.feature) as { number: number }).number;
  assert.deepEqual([at(built.id).itemNumber, at(built.id).itemStatus, at(built.id).pull?.url], [number, 'staged', 'https://github.com/o/r/pull/7']);
  assert.equal(at(built.id).suggestVouch?.reason, `built ${ctx.projectSlug} #${number} in #7`);
  assert.equal(at(known.id).suggestVouch, null, 'already trusted, whatever the case of the login');
  for (let n = 0; n < 30; n++) await claim(`dev${n}`, n % 2 ? 'active' : 'built', null);
  const many = count(() => listClaims(ctx.projectId));
  assert.equal(many.out.length, 32);
  assert.equal(many.n, few.n, `${many.n} queries for 32 claims, ${few.n} for 2`);
});
