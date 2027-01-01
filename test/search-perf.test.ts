import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { body, createTestApp, TRIAGE_TOKEN, type TestApp } from './helpers';

// items.search stays fast on a realistic deployment: a few thousand items across projects, with
// votes, comments and pledges. A typical search (a word, a sort, every project) must answer in
// under ~50 ms on a laptop, through the real REST route. The median of several runs is measured,
// so one slow tick (GC) doesn't fail it. In the full suite every test file runs in parallel and
// competes for the CPU, so there the budget is 250 ms: loose enough not to flake, still tight
// enough to catch a real regression (the old duplicate matcher took seconds). `pnpm test:perf`
// runs it alone against the real 50 ms budget. PERF_BUDGET_MS overrides either.
const BUDGET = Number(process.env.PERF_BUDGET_MS) || (process.env.npm_lifecycle_event === 'test:perf' ? 50 : 250);
let ctx: TestApp;
before(async () => {
  ctx = await createTestApp({ env: { RATE_LIMIT_MAX: '100000' } });
  const { db, uid } = await import('../src/db');
  const words = ['dark', 'mode', 'export', 'pdf', 'epub', 'plugin', 'windows', 'linux', 'sync', 'theme', 'keyboard', 'shortcut', 'search', 'filter', 'api', 'webhook', 'cli', 'completion', 'zsh', 'fish'];
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 48271) % 2147483647), seed % n);
  const stamp = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const statuses = ['staged', 'staged', 'staged', 'roadmap', 'roadmap', 'accepted', 'shipped', 'declined'];
  db.exec('BEGIN');
  for (let p = 0; p < 6; p++) {
    const pid = uid();
    db.prepare('INSERT INTO projects (id, slug, name) VALUES (?, ?, ?)').run(pid, `perf-${p}`, `Perf ${p}`);
    for (let n = 0; n < 500; n++) {
      const id = uid();
      const status = statuses[rnd(statuses.length)];
      const title = Array.from({ length: 4 }, () => words[rnd(words.length)]).join(' ');
      const bodyText = Array.from({ length: 40 }, () => words[rnd(words.length)]).join(' ');
      db.prepare(
        'INSERT INTO features (id, project_id, number, title, body, status, source, goal_cents, deadline_at, interest_count, created_at, flagged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(id, pid, n + 1, title, bodyText, status, rnd(3) ? 'visitor' : 'maintainer', status === 'accepted' || status === 'shipped' ? 1000 * (1 + rnd(50)) : null, status === 'accepted' ? stamp(-24 * rnd(60)) : null, rnd(40), stamp(rnd(24 * 365)), rnd(20) ? null : stamp(5));
      const v = rnd(12);
      for (let k = 0; k < v; k++) db.prepare('INSERT INTO votes (id, feature_id, browser_token, status, created_at) VALUES (?, ?, ?, ?, ?)').run(uid(), id, `b${k}`, rnd(10) ? 'counted' : 'held', stamp(rnd(24 * 60)));
      if (rnd(4) === 0) db.prepare('INSERT INTO comments (id, feature_id, body, created_at) VALUES (?, ?, ?, ?)').run(uid(), id, 'a comment', stamp(rnd(24 * 90)));
      if (status === 'accepted' || status === 'shipped')
        for (let k = 0; k < 1 + rnd(4); k++)
          db.prepare("INSERT INTO pledges (id, feature_id, amount_cents, status, rail, livemode, consent_text, deadline_at, payment_method_ref, created_at) VALUES (?, ?, ?, ?, 'stripe', 0, 'ok', ?, 'pm', ?)").run(
            uid(),
            id,
            500 * (1 + rnd(20)),
            status === 'shipped' ? 'collected' : 'active',
            stamp(-24 * 30),
            stamp(rnd(24 * 30)),
          );
    }
  }
  db.exec('COMMIT');
  db.exec('ANALYZE');
});
after(async () => {
  await ctx.close();
});

async function timed(qs: string) {
  const runs: number[] = [];
  let out: { status: string; result: { items: unknown[]; total: number } } | undefined;
  for (let k = 0; k < 7; k++) {
    const t0 = performance.now();
    const res = await ctx.app.inject({ method: 'GET', url: '/v1/items?' + qs, headers: { authorization: `Bearer ${TRIAGE_TOKEN}` } });
    runs.push(performance.now() - t0);
    out = body(res);
  }
  assert.equal(out!.status, 'done', JSON.stringify(out));
  const firstRun = runs[0];
  runs.sort((a, b) => a - b);
  return { median: runs[3], first: firstRun, total: out!.result.total, n: out!.result.items.length };
}

test(`a typical search over 3,000 items in 6 projects answers in under ${BUDGET} ms`, async () => {
  const cases = [
    'q=dark%20mode&sort=votes',
    'q=export&sort=funded&since=30d',
    'sort=trending&window=7d',
    'sort=votes',
    'sort=newest&project=perf-2',
    'needsReview=true&sort=votes',
    'q=plugin&list=community&sort=interest&limit=100',
    'fundedAtLeast=75&openForPledges=true&sort=funded',
    'quietFor=30&sort=newest',
  ];
  const report: string[] = [];
  const results: { qs: string; median: number; n: number }[] = [];
  for (const qs of cases) {
    const r = await timed(qs);
    report.push(`${r.median.toFixed(1).padStart(6)} ms  ${String(r.total).padStart(5)} matches  ${qs}`);
    results.push({ qs, ...r });
  }
  // Possible duplicates run Lane C's keyword matcher over each project once, then remember it
  // until a request's words change: the first call pays, the next ones don't.
  const first = await timed('possibleDuplicate=true&project=perf-1');
  const again = await timed('possibleDuplicate=true&project=perf-1&sort=funded');
  report.push(`${again.median.toFixed(1).padStart(6)} ms  ${String(again.total).padStart(5)} matches  possibleDuplicate (remembered; first call ${first.first.toFixed(0)} ms)`);
  results.push({ qs: 'possibleDuplicate, remembered', ...again });
  console.log(report.join('\n'));
  for (const r of results) {
    assert.ok(r.median < BUDGET, `${r.qs}: median ${r.median.toFixed(1)} ms (budget ${BUDGET} ms)`);
    assert.ok(r.n > 0, `${r.qs} found something`);
  }
});
