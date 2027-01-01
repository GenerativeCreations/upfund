import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp, type TestApp } from './helpers';
import { CoreError } from '../src/core';

// The outbox (architecture §1b): tracker writes wait here and go out under GitHub's secondary
// limits (80 content-creating requests a minute, 500 an hour), with retries, and one pending job
// per key, so a burst of changes is one write and a retry never sends twice.
let ctx: TestApp;
let outbox: typeof import('../src/trackers/outbox');
before(async () => {
  ctx = await createTestApp();
  outbox = await import('../src/trackers/outbox');
});
after(async () => {
  await ctx.close();
});
const reset = async () => (await import('../src/db')).db.exec('DELETE FROM tracker_outbox; DELETE FROM tracker_writes;');

test('paced under GitHub’s limits: never more than PACE a minute or an hour, and it says when it resumes', async () => {
  await reset();
  const sent: number[] = [];
  let t = Date.parse('2026-10-01T00:00:00Z');
  outbox.registerRunner('test.write', {
    cost: 1,
    async run(_p, c) {
      c.spend();
      sent.push(t);
    },
  });
  for (let i = 0; i < 1000; i++) outbox.enqueue('test.write', `k${i}`, { i }, { now: new Date(t) });
  const clock = () => new Date(t);
  const first = await outbox.drain({ now: clock });
  assert.equal(first.done, outbox.PACE.perMinute, 'a minute’s worth, then it stops');
  assert.ok(first.pausedUntil && Date.parse(first.pausedUntil) === t + 60_000, 'and says when the minute frees up');
  // Walk the clock through two hours, draining every 10 seconds, like the server's timer.
  for (let s = 0; s < 7200; s += 10) {
    t += 10_000;
    await outbox.drain({ now: clock });
  }
  for (const at of sent) {
    assert.ok(sent.filter((x) => x > at - 60_000 && x <= at).length <= outbox.PACE.perMinute, 'per minute');
    assert.ok(sent.filter((x) => x > at - 3_600_000 && x <= at).length <= outbox.PACE.perHour, 'per hour');
  }
  assert.ok(outbox.PACE.perMinute < 80 && outbox.PACE.perHour < 500, 'under GitHub’s own numbers');
  const start = sent[0];
  assert.ok(sent[outbox.PACE.perHour] >= start + 3_600_000, 'past an hour’s worth, it waits for the first to leave the window');
  assert.ok(sent.length < 1000, 'a big first sync trickles over hours');
  assert.equal(outbox.outboxState().pending, 1000 - sent.length);
});

test('one pending job per key: a burst of changes is one write with the latest payload', async () => {
  await reset();
  const got: unknown[] = [];
  outbox.registerRunner('test.status', { cost: 1, run: async (p, c) => (c.spend(), got.push(p)) });
  for (let i = 1; i <= 5; i++) assert.equal(outbox.enqueue('test.status', 'status:link-1', { v: i }).coalesced, i > 1);
  await outbox.drain();
  assert.deepEqual(got, [{ v: 5 }]);
  // Queued again after it ran: a new job (a later change is a later edit).
  outbox.enqueue('test.status', 'status:link-1', { v: 6 });
  await outbox.drain();
  assert.deepEqual(got, [{ v: 5 }, { v: 6 }]);
});

test('retries: a rate limit waits for GitHub’s reset without using an attempt; other errors back off, then fail visibly', async () => {
  await reset();
  let t = Date.parse('2026-10-02T00:00:00Z');
  const clock = () => new Date(t);
  let calls = 0;
  const resetAt = new Date(t + 15 * 60_000).toISOString();
  outbox.registerRunner('test.limited', {
    cost: 1,
    async run() {
      calls++;
      if (calls === 1) throw new CoreError(429, 'github_rate_limited', { resetAt });
      return 'ok';
    },
  });
  outbox.enqueue('test.limited', 'lim', {}, { now: clock() });
  const r1 = await outbox.drain({ now: clock });
  assert.equal(r1.pausedUntil, resetAt);
  t += 60_000;
  assert.equal((await outbox.drain({ now: clock })).done, 0, 'nothing before the reset');
  t = Date.parse(resetAt);
  assert.equal((await outbox.drain({ now: clock })).done, 1);

  outbox.registerRunner('test.flaky', { cost: 1, run: async () => Promise.reject(new CoreError(502, 'github_unreachable')) });
  outbox.enqueue('test.flaky', 'flaky', {}, { now: clock() });
  for (let i = 0; i < 40; i++) {
    await outbox.drain({ now: clock });
    t += 3_600_000;
  }
  const s = outbox.outboxState();
  assert.equal(s.failed, 1, 'gave up after MAX_ATTEMPTS');
  assert.equal((s.failures[0] as { attempts: number }).attempts, outbox.MAX_ATTEMPTS);
  assert.equal(outbox.retryFailed('github', clock()), 1, 'Sync now puts it back');

  outbox.registerRunner('test.refused', { cost: 1, run: async () => Promise.reject(new CoreError(409, 'not_adopted')) });
  outbox.enqueue('test.refused', 'refused', {}, { now: clock() });
  await outbox.drain({ now: clock });
  assert.equal((await import('../src/db')).db.prepare("SELECT status, attempts FROM tracker_outbox WHERE key = 'refused'").get()!.status, 'failed', 'a refusal about the data is final at once');
});

test('a job runs once even when two drains race for it', async () => {
  await reset();
  let runs = 0;
  outbox.registerRunner('test.slow', {
    cost: 1,
    async run() {
      runs++;
      await new Promise((r) => setTimeout(r, 20));
    },
  });
  outbox.enqueue('test.slow', 'slow', {});
  await Promise.all([outbox.drain(), outbox.drain(), outbox.drain()]);
  assert.equal(runs, 1);
});

test('a job a restart cut off mid-run goes back in the queue; a newer one for the same key wins; it still gives up', async () => {
  await reset();
  const { db } = await import('../src/db');
  const ran: unknown[] = [];
  outbox.registerRunner('test.cut', { cost: 1, run: async (p) => void ran.push(p) });
  // As a killed process leaves them: claimed, never finished.
  const cutOff = (id: string, attempts = 1) => db.prepare("UPDATE tracker_outbox SET status = 'running', attempts = ? WHERE id = ?").run(attempts, id);
  const status = (id: string) => (db.prepare('SELECT status FROM tracker_outbox WHERE id = ?').get(id) as { status: string }).status;
  const alone = outbox.enqueue('test.cut', 'alone', { v: 'alone' }).id;
  cutOff(alone);
  const older = outbox.enqueue('test.cut', 'same', { v: 'older' }).id;
  cutOff(older);
  const newer = outbox.enqueue('test.cut', 'same', { v: 'newer' }).id;
  const poison = outbox.enqueue('test.cut', 'poison', { v: 'poison' }).id;
  cutOff(poison, outbox.MAX_ATTEMPTS);
  await outbox.drain();
  assert.deepEqual([alone, older, newer, poison].map(status), ['done', 'superseded', 'done', 'failed']);
  assert.deepEqual(ran.map((p) => (p as { v: string }).v).sort(), ['alone', 'newer']);
  assert.equal(outbox.outboxState().failed, 1, 'shown in Settings, where Sync now tries it again');
});
