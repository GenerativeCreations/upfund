/**
 * One writer per database (security M4). Compare-and-set in SQLite is atomic only inside one
 * process on one file: two processes writing the same file (an overlapping deploy, a second
 * process by mistake) must not both run the money engine. The holder renews every 20 seconds;
 * a holder silent for a minute has gone. Separate machines each with their own volume can't see
 * each other here: /api/health shows this instance's id, and fly.toml pins one machine.
 */
import { randomBytes } from 'node:crypto';
import { db } from '../db';
import { iso } from '../core';

// A random id per process, never the hostname: /api/health is public, and a self-hoster's machine
// name (often their own name) is not ours to publish. A new process was already a new holder (the
// pid changed), so the lease behaves exactly as before.
const processId = `proc-${randomBytes(6).toString('hex')}`;

export const instanceId = () => process.env.FLY_MACHINE_ID?.trim() || processId;

export function takeWriterLease() {
  db.exec("CREATE TABLE IF NOT EXISTS writer_lease (id INTEGER PRIMARY KEY CHECK (id = 1), holder TEXT NOT NULL, renewed_at TEXT NOT NULL)");
  const me = instanceId();
  const stale = () => iso(new Date(Date.now() - 60_000));
  const claim = () =>
    Number(
      db
        .prepare(
          `INSERT INTO writer_lease (id, holder, renewed_at) VALUES (1, ?, ?)
           ON CONFLICT (id) DO UPDATE SET holder = excluded.holder, renewed_at = excluded.renewed_at
           WHERE writer_lease.holder = excluded.holder OR writer_lease.renewed_at < ?`,
        )
        .run(me, iso(new Date()), stale()).changes,
    ) === 1;
  if (!claim()) {
    const r = db.prepare('SELECT holder, renewed_at FROM writer_lease WHERE id = 1').get() as { holder: string; renewed_at: string };
    return { ok: false as const, holder: r.holder, seen: r.renewed_at };
  }
  const timer = setInterval(() => {
    if (!claim()) {
      console.error('upfund: lost the database writer lease to another process; stopping.');
      process.exit(1);
    }
  }, 20_000);
  timer.unref();
  return {
    ok: true as const,
    release() {
      clearInterval(timer);
      db.prepare('DELETE FROM writer_lease WHERE id = 1 AND holder = ?').run(me);
    },
  };
}
