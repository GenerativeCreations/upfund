/**
 * The outbox: every write Upfund makes to a tracker waits here and is sent at a pace the tracker
 * allows (architecture §1b). GitHub's secondary limits are 80 content-creating requests a minute
 * and 500 an hour; Upfund stays under them with a margin (PACE), counting what it actually sent
 * (`tracker_writes`, so a restart doesn't forget), so a first sync of 1,000 issues trickles out
 * over hours instead of tripping the limit.
 *
 *   idempotent  one pending job per key (a status comment's key is its link): a newer payload
 *               replaces the waiting one, so a burst of changes is one edit. Every runner is itself
 *               safe to repeat (it finds what it made by id or hidden marker before creating).
 *   retries     a rate limit waits until the reset GitHub named; anything else backs off
 *               (30 s, doubling, at most an hour) and gives up after MAX_ATTEMPTS, visible in
 *               Settings → GitHub, where "Sync now" tries failed jobs again.
 *   restarts    a job cut off mid-run (a restart or a crash) goes back in the queue at the next drain.
 *   once        a job is claimed by compare-and-set, so two drains never run it twice.
 */
import { CoreError } from '../core';
import { db, uid } from '../db';
import './store';

/** GitHub allows 80 a minute and 500 an hour; these leave room for clock skew and other callers. */
export const PACE = { perMinute: 70, perHour: 450 };
export const MAX_ATTEMPTS = 6;

export interface RunContext {
  /** Count one content-creating request, just before sending it. */
  spend(): void;
  now: Date;
}
export interface Runner {
  /** The most content-creating requests one run makes: the budget must have this much room. */
  cost: number;
  run(payload: any, ctx: RunContext): Promise<unknown>;
}
const runners = new Map<string, Runner>();
export const registerRunner = (kind: string, r: Runner) => void runners.set(kind, r);

interface Job {
  id: string;
  tracker: string;
  kind: string;
  key: string;
  payload: string;
  attempts: number;
  next_at: string;
}

/**
 * Queue a write. A job with the same key still waiting takes the new payload instead (the latest
 * state wins, and it is still one write).
 */
export function enqueue(kind: string, key: string, payload: unknown, o: { projectId?: string | null; tracker?: string; now?: Date } = {}) {
  const now = (o.now ?? new Date()).toISOString();
  const body = JSON.stringify(payload);
  const waiting = db.prepare("SELECT id FROM tracker_outbox WHERE key = ? AND status = 'pending'").get(key) as { id: string } | undefined;
  if (waiting) {
    db.prepare("UPDATE tracker_outbox SET payload = ?, kind = ? WHERE id = ? AND status = 'pending'").run(body, kind, waiting.id);
    return { id: waiting.id, coalesced: true };
  }
  const id = uid();
  db.prepare('INSERT INTO tracker_outbox (id, tracker, kind, key, project_id, payload, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, o.tracker ?? 'github', kind, key, o.projectId ?? null, body, now, now);
  return { id, coalesced: false };
}

/** When a write with this key was first queued (an earlier job for it may have been sent already). */
export const firstQueuedAt = (key: string) => (db.prepare('SELECT MIN(created_at) AS at FROM tracker_outbox WHERE key = ?').get(key) as { at: string | null }).at;

/** Content-creating requests sent in the last minute and hour. */
export function spent(tracker: string, now: Date) {
  const since = (ms: number) => Number((db.prepare('SELECT COUNT(*) AS n FROM tracker_writes WHERE tracker = ? AND at > ?').get(tracker, new Date(now.getTime() - ms).toISOString()) as { n: number }).n);
  return { minute: since(60_000), hour: since(3_600_000) };
}
function recordWrite(tracker: string, now: Date) {
  db.prepare('INSERT INTO tracker_writes (id, tracker, at) VALUES (?, ?, ?)').run(uid(), tracker, now.toISOString());
}
/** When the budget next has room for `cost` more (the oldest counted write leaves its window). */
function roomAt(tracker: string, now: Date, cost: number): Date {
  const s = spent(tracker, now);
  let at = now.getTime();
  if (s.minute + cost > PACE.perMinute) {
    const oldest = db.prepare('SELECT at FROM tracker_writes WHERE tracker = ? AND at > ? ORDER BY at LIMIT 1 OFFSET ?').get(tracker, new Date(now.getTime() - 60_000).toISOString(), s.minute + cost - PACE.perMinute - 1) as { at: string } | undefined;
    at = Math.max(at, oldest ? Date.parse(oldest.at) + 60_000 : at + 60_000);
  }
  if (s.hour + cost > PACE.perHour) {
    const oldest = db.prepare('SELECT at FROM tracker_writes WHERE tracker = ? AND at > ? ORDER BY at LIMIT 1 OFFSET ?').get(tracker, new Date(now.getTime() - 3_600_000).toISOString(), s.hour + cost - PACE.perHour - 1) as { at: string } | undefined;
    at = Math.max(at, oldest ? Date.parse(oldest.at) + 3_600_000 : at + 3_600_000);
  }
  return new Date(at);
}

const backoff = (attempts: number) => Math.min(3_600_000, 30_000 * 2 ** Math.max(0, attempts - 1));

type DrainResult = { done: number; retried: number; failed: number; pausedUntil: string | null };
let running: Promise<DrainResult> | null = null;

/**
 * Send what's due, as far as the budget allows. `now` is a clock (tests move it). Answers what
 * happened, and when the budget frees up if it stopped for the pace. One drain at a time: a caller
 * arriving mid-drain waits for it, then drains what's left (so nothing it queued is skipped).
 */
export async function drain(o: { now?: () => Date; limit?: number; tracker?: string } = {}): Promise<DrainResult> {
  while (running) await running.catch(() => null);
  running = drainOnce(o);
  try {
    return await running;
  } finally {
    running = null;
  }
}

/**
 * Jobs claimed by a run that never finished. Only one drain runs at a time and only one process
 * writes this database (the writer lease), so as a drain starts, any job still 'running' was cut off.
 * A newer waiting job for the same key wins, and one that used up its attempts fails visibly.
 */
function requeueCutOff(tracker: string) {
  const cut = db.prepare("SELECT id, key, attempts FROM tracker_outbox WHERE tracker = ? AND status = 'running' ORDER BY created_at DESC").all(tracker) as { id: string; key: string; attempts: number }[];
  for (const j of cut) {
    const newer = db.prepare("SELECT 1 AS x FROM tracker_outbox WHERE key = ? AND status = 'pending'").get(j.key);
    const next = newer ? 'superseded' : Number(j.attempts) >= MAX_ATTEMPTS ? 'failed' : 'pending';
    db.prepare("UPDATE tracker_outbox SET status = ?, last_error = 'interrupted' WHERE id = ? AND status = 'running'").run(next, j.id);
  }
}

async function drainOnce(o: { now?: () => Date; limit?: number; tracker?: string }): Promise<DrainResult> {
  const clock = o.now ?? (() => new Date());
  const tracker = o.tracker ?? 'github';
  const out: DrainResult = { done: 0, retried: 0, failed: 0, pausedUntil: null };
  requeueCutOff(tracker);
  {
    db.prepare('DELETE FROM tracker_writes WHERE at < ?').run(new Date(clock().getTime() - 3_600_000).toISOString());
    for (let n = 0; n < (o.limit ?? 500); n++) {
      const now = clock();
      const job = db.prepare("SELECT id, tracker, kind, key, payload, attempts, next_at FROM tracker_outbox WHERE tracker = ? AND status = 'pending' AND next_at <= ? ORDER BY next_at, created_at LIMIT 1").get(tracker, now.toISOString()) as Job | undefined;
      if (!job) break;
      const runner = runners.get(job.kind);
      if (!runner) {
        db.prepare("UPDATE tracker_outbox SET status = 'failed', last_error = ? WHERE id = ?").run('unknown_kind', job.id);
        out.failed++;
        continue;
      }
      const room = roomAt(tracker, now, runner.cost);
      if (room.getTime() > now.getTime()) {
        out.pausedUntil = room.toISOString();
        break;
      }
      if (!Number(db.prepare("UPDATE tracker_outbox SET status = 'running', attempts = attempts + 1 WHERE id = ? AND status = 'pending'").run(job.id).changes)) continue;
      try {
        const result = await runner.run(JSON.parse(job.payload), { now, spend: () => recordWrite(tracker, clock()) });
        db.prepare("UPDATE tracker_outbox SET status = 'done', done_at = ?, result = ?, last_error = NULL WHERE id = ?").run(clock().toISOString(), JSON.stringify(result ?? null), job.id);
        out.done++;
      } catch (e) {
        const err = e instanceof CoreError ? e : null;
        const attempts = job.attempts + 1;
        if (err?.code === 'github_rate_limited') {
          // Not the job's fault: wait for the reset GitHub named, without counting an attempt.
          const at = typeof err.extra?.resetAt === 'string' ? err.extra.resetAt : new Date(now.getTime() + 60_000).toISOString();
          db.prepare("UPDATE tracker_outbox SET status = 'pending', attempts = attempts - 1, next_at = ?, last_error = ? WHERE id = ?").run(at, 'rate_limited', job.id);
          out.pausedUntil = at;
          out.retried++;
          break;
        }
        // A refusal about the data (not adopted, gone, not allowed) won't change by retrying.
        const final = (err && err.status >= 400 && err.status < 500 && err.status !== 429) || attempts >= MAX_ATTEMPTS;
        const why = err ? `${err.code}${err.extra?.githubStatus ? ` (${String(err.extra.githubStatus)})` : ''}` : 'error';
        if (final) {
          db.prepare("UPDATE tracker_outbox SET status = 'failed', last_error = ? WHERE id = ?").run(why, job.id);
          out.failed++;
        } else {
          db.prepare("UPDATE tracker_outbox SET status = 'pending', next_at = ?, last_error = ? WHERE id = ?").run(new Date(now.getTime() + backoff(attempts)).toISOString(), why, job.id);
          out.retried++;
        }
      }
    }
  }
  return out;
}

/** Failed jobs, back in the queue (Settings → GitHub → Sync now). A newer pending one for the same key wins. */
export function retryFailed(tracker = 'github', now = new Date()) {
  const failed = db.prepare("SELECT id, key FROM tracker_outbox WHERE tracker = ? AND status = 'failed'").all(tracker) as { id: string; key: string }[];
  let n = 0;
  for (const f of failed) {
    if (db.prepare("SELECT 1 AS x FROM tracker_outbox WHERE key = ? AND status = 'pending'").get(f.key)) {
      db.prepare("UPDATE tracker_outbox SET status = 'superseded' WHERE id = ?").run(f.id);
      continue;
    }
    db.prepare("UPDATE tracker_outbox SET status = 'pending', attempts = 0, next_at = ? WHERE id = ? AND status = 'failed'").run(now.toISOString(), f.id);
    n++;
  }
  return n;
}

/** What's waiting and what failed, for Settings → GitHub (per project when given). */
export function outboxState(projectId?: string) {
  const where = projectId ? 'AND project_id = ?' : '';
  const args = projectId ? [projectId] : [];
  const count = (status: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM tracker_outbox WHERE status = ? ${where}`).get(status, ...args) as { n: number }).n);
  const failures = db.prepare(`SELECT kind, key, last_error, attempts FROM tracker_outbox WHERE status = 'failed' ${where} ORDER BY created_at DESC LIMIT 10`).all(...args);
  const next = db.prepare(`SELECT next_at FROM tracker_outbox WHERE status = 'pending' ${where} ORDER BY next_at LIMIT 1`).get(...args) as { next_at: string } | undefined;
  return { pending: count('pending'), failed: count('failed'), done: count('done'), nextAt: next?.next_at ?? null, failures };
}
