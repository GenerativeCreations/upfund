import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { body, createTestApp, TRIAGE_TOKEN, type TestApp } from './helpers';

// items.search histogram: what each time window would hold, for the board's sliders and for an
// agent. Every filter applies except the created-within window; the unit follows the sort; hours for
// the last 48 hours, UTC days before that.
let ctx: TestApp;
let db: import('node:sqlite').DatabaseSync;
let uid: () => string;
const H = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
let pid = '';
let n = 5000;
const item = (title: string, createdAgo: number, o: Record<string, string | number | null> = {}) => {
  const id = uid();
  const row = { title, status: 'staged', source: 'visitor', created_at: ago(createdAgo), number: ++n, ...o };
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO features (id, project_id, ${cols.join(', ')}) VALUES (?, ?, ${cols.map(() => '?').join(', ')})`).run(id, pid, ...(Object.values(row) as (string | number | null)[]));
  return id;
};
let tok = 0;
const vote = (f: string, at: number, status = 'counted') => db.prepare('INSERT INTO votes (id, feature_id, browser_token, status, created_at) VALUES (?, ?, ?, ?, ?)').run(uid(), f, `h${++tok}`, status, ago(at));

before(async () => {
  ctx = await createTestApp();
  ({ db, uid } = await import('../src/db'));
  pid = uid();
  db.prepare('INSERT INTO projects (id, slug, name) VALUES (?, ?, ?)').run(pid, 'hist', 'Hist');
  const a = item('Alpha export', 2 * H); // hourly bucket
  const b = item('Beta export', 30 * H); // hourly
  const c = item('Gamma sync', 10 * 24 * H); // daily
  item('Delta export', 400 * 24 * H, { hidden: 1 }); // hidden: not on the default tab
  vote(a, 1 * H);
  vote(a, 1.2 * H);
  vote(b, 5 * 24 * H);
  vote(c, 3 * 24 * H);
  vote(c, 3 * 24 * H, 'held'); // held: not counted
});
after(async () => ctx.close());

const search = async (q: Record<string, string | boolean>) => {
  const res = await ctx.app.inject({ method: 'GET', url: '/v1/items?' + new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)] as [string, string])).toString(), headers: { authorization: `Bearer ${TRIAGE_TOKEN}` } });
  const out = body<{ status: string; result: any }>(res);
  assert.equal(out.status, 'done', JSON.stringify(out));
  return out.result;
};
const sum = (bs: { value: number }[]) => bs.reduce((x, b) => x + b.value, 0);

test('off by default: no histogram unless asked', async () => {
  assert.equal((await search({ project: 'hist' })).histogram, undefined);
});

test('newest: a count of items by creation; the created-within window is left out, every other filter kept', async () => {
  const r = await search({ project: 'hist', sort: 'newest', since: '24h', histogram: true });
  assert.equal(r.total, 1, 'the list itself is still windowed');
  const h = r.histogram;
  assert.equal(h.unit, 'count');
  assert.deepEqual(h.noun, ['request', 'requests']);
  assert.equal(sum(h.created), 3, 'all three visible items, whatever the window');
  assert.deepEqual(h.created.map((b: { hours: number }) => b.hours), [24, 1, 1], 'oldest first: a UTC day, then hours in the last 48');
  for (const b of h.created) assert.ok(b.hours === 1 ? /T\d\d:00:00Z$/.test(b.at) : /T00:00:00Z$/.test(b.at), b.at);
  // Votes cast, on the items this (windowed) search matches: item a's two votes only.
  assert.equal(sum(h.votes), 2);
  // A search narrows it; the hidden tab changes which items count.
  const ex = await search({ project: 'hist', sort: 'newest', q: 'export', histogram: true });
  assert.equal(sum(ex.histogram.created), 2, JSON.stringify(ex.items.map((i: { title: unknown }) => i.title)));
  assert.equal(sum((await search({ project: 'hist', sort: 'newest', visibility: 'hidden', histogram: true })).histogram.created), 1);
});

test('the unit follows the sort: votes and trending count votes, funded is dollars', async () => {
  const v = (await search({ project: 'hist', sort: 'votes', histogram: true })).histogram;
  assert.equal(v.unit, 'votes');
  assert.equal(sum(v.created), 4, 'counted votes on each item, at its creation time (the held vote is left out)');
  assert.equal(sum(v.votes), 4);
  assert.equal((await search({ project: 'hist', sort: 'trending', histogram: true })).histogram.unit, 'votes');
  const f = (await search({ project: 'hist', sort: 'funded', histogram: true })).histogram;
  assert.deepEqual([f.unit, f.currency, sum(f.created)], ['currency', 'USD', 0]);
});

test('an agent gets the same through the CLI flag (the op’s input)', async () => {
  const { allOps } = await import('../src/registry/catalog');
  const op = allOps().find((o) => o.name === 'items.search')!;
  assert.ok(JSON.stringify(op.input).includes('"histogram"'));
});
