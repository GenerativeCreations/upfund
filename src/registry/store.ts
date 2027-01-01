/**
 * The registry's own tables: the activity log and the config revisions. Made here, not in db.ts,
 * because nothing else uses them.
 * Plain SQL, Postgres-portable, TEXT timestamps in UTC like the rest of the schema.
 *
 * Approvals are Lane A's (`src/approvals`, table `approvals`): the registry proposes into that
 * queue and never decides.
 */
import { addSequence, db, NEXT_SEQ, uid } from '../db';

db.exec(`
  CREATE TABLE IF NOT EXISTS op_log (
    id TEXT PRIMARY KEY,
    op TEXT NOT NULL,
    actor TEXT NOT NULL,
    client TEXT NOT NULL,
    outcome TEXT NOT NULL,
    project_id TEXT,
    item_id TEXT,
    approval_id TEXT,
    error TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_op_log_created ON op_log(created_at);
  CREATE TABLE IF NOT EXISTS config_revisions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    config TEXT NOT NULL,
    actor TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(project_id, revision)
  );
`);
addSequence('op_log');

export const nowIso = (d = new Date()) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

/** Stable JSON: object keys sorted, so equal values always compare equal. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return '{' + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonical(o[k])).join(',') + '}';
  }
  return JSON.stringify(v ?? null);
}

// ─── Activity log: every write, by whom, through which client ─────────────────────────────────

export function logOp(e: { op: string; actor: string; client: string; outcome: string; projectId?: string | null; itemId?: string | null; approvalId?: string | null; error?: string | null }) {
  db.prepare(`INSERT INTO op_log (id, op, actor, client, outcome, project_id, item_id, approval_id, error, created_at, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${NEXT_SEQ('op_log')})`).run(
    uid(),
    e.op,
    e.actor,
    e.client,
    e.outcome,
    e.projectId ?? null,
    e.itemId ?? null,
    e.approvalId ?? null,
    e.error ?? null,
    nowIso(),
  );
}

/** How many of these operations an actor has run since a time. */
export const runsSince = (actor: string, ops: string[], since: Date) =>
  Number((db.prepare(`SELECT COUNT(*) AS n FROM op_log WHERE actor = ? AND outcome = 'done' AND created_at >= ? AND op IN (${ops.map(() => '?').join(', ')})`).get(actor, nowIso(since), ...ops) as { n: number }).n);

export const activity = (f: { projectId?: string; limit?: number } = {}) =>
  db
    .prepare(`SELECT op, actor, client, outcome, project_id, item_id, approval_id, error, created_at FROM op_log ${f.projectId ? 'WHERE project_id = ?' : ''} ORDER BY created_at DESC, seq DESC LIMIT ?`)
    .all(...(f.projectId ? [f.projectId] : []), Math.min(Math.max(f.limit ?? 100, 1), 500));
