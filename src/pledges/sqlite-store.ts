import { db } from '../db';
import type { FundingState, MatchLine, MatchPool, Pledge, PledgeExpect, PledgeQuery, PledgeStore } from '../core';
import { BACKER_STATUSES, PLEDGED_STATUSES, PROMISED_STATUSES } from '../core';
import type { BillingDetails } from '../core';

// SQL twins of the core money rule (core/model.ts: featureMoney), used by
// the board so it can sort and total in one query. The audit checks these against the rule.
// `livemode` is 0 or 1 (a number the caller computed, never user input).
const inList = (xs: readonly string[]) => xs.map((x) => `'${x.replace(/'/g, "''")}'`).join(', ');
const mode = (livemode: number) => (livemode ? 1 : 0);
export const PLEDGED_CENTS_SQL = (livemode: number) => `COALESCE((SELECT SUM(pl.amount_cents) FROM pledges pl
    WHERE pl.feature_id = f.id AND pl.pool_id IS NULL AND pl.livemode = ${mode(livemode)} AND pl.status IN (${inList(PLEDGED_STATUSES)})
      AND pl.payment_method_ref IS NOT NULL), 0)`;
export const COLLECTED_CENTS_SQL = (livemode: number) => `COALESCE((SELECT SUM(pl.amount_cents) FROM pledges pl
    WHERE pl.feature_id = f.id AND pl.livemode = ${mode(livemode)} AND pl.status = 'collected' AND pl.payment_ref IS NOT NULL), 0)`;
/** Accepted company promises not yet invoiced (never money; the board shows them on their own line). */
export const PROMISED_CENTS_SQL = (livemode: number) => `COALESCE((SELECT SUM(pl.amount_cents) FROM pledges pl
    WHERE pl.feature_id = f.id AND pl.pool_id IS NULL AND pl.livemode = ${mode(livemode)} AND pl.collect_by = 'invoice' AND pl.accepted_at IS NOT NULL
      AND pl.status IN (${inList(PROMISED_STATUSES)})), 0)`;
/** The part of those promises that covers the item's goal: all of them where its frozen terms count promises, else none (core/model.ts: coveredCents). */
export const PROMISED_TOWARD_GOAL_SQL = (livemode: number) => `COALESCE((SELECT SUM(pl.amount_cents) FROM pledges pl JOIN features ft ON ft.id = pl.feature_id
    WHERE pl.feature_id = f.id AND pl.pool_id IS NULL AND pl.livemode = ${mode(livemode)} AND pl.collect_by = 'invoice' AND pl.accepted_at IS NOT NULL
      AND pl.status IN (${inList(PROMISED_STATUSES)}) AND ft.terms LIKE '%"goalAllOrNothing":true%' AND ft.terms LIKE '%"goalCountsPromises":true%'), 0)`;
/** Accepted company promises whose invoice was sent and isn't paid yet. */
export const INVOICED_CENTS_SQL = (livemode: number) => `COALESCE((SELECT SUM(pl.amount_cents) FROM pledges pl
    WHERE pl.feature_id = f.id AND pl.pool_id IS NULL AND pl.livemode = ${mode(livemode)} AND pl.collect_by = 'invoice' AND pl.accepted_at IS NOT NULL
      AND pl.status = 'invoiced'), 0)`;
/** How many accepted promises are waiting (promised) or sent (invoiced): "by 2 companies". */
export const PROMISED_COUNT_SQL = (livemode: number) => `(SELECT COUNT(*) FROM pledges pl
    WHERE pl.feature_id = f.id AND pl.pool_id IS NULL AND pl.livemode = ${mode(livemode)} AND pl.collect_by = 'invoice' AND pl.accepted_at IS NOT NULL
      AND pl.status IN (${inList(PROMISED_STATUSES)}))`;
export const INVOICED_COUNT_SQL = (livemode: number) => `(SELECT COUNT(*) FROM pledges pl
    WHERE pl.feature_id = f.id AND pl.pool_id IS NULL AND pl.livemode = ${mode(livemode)} AND pl.collect_by = 'invoice' AND pl.accepted_at IS NOT NULL
      AND pl.status = 'invoiced')`;
export const BACKERS_SQL = (livemode: number) => `(SELECT COUNT(*) FROM pledges pl
    WHERE pl.feature_id = f.id AND pl.pool_id IS NULL AND pl.livemode = ${mode(livemode)} AND pl.status IN (${inList(BACKER_STATUSES)})
      AND pl.payment_method_ref IS NOT NULL)`;

const PLEDGE_COLUMNS = [
  'id', 'feature_id', 'amount_cents', 'currency', 'status', 'rail', 'livemode', 'collect_by', 'accepted_at', 'invoice_due_days', 'invoice_grace_days', 'invoice_attempts', 'invoice_claim', 'invoice_first_claim_at', 'pool_id', 'checkout_ref', 'customer_ref', 'setup_ref',
  'payment_method_ref', 'payment_ref', 'pay_link_ref', 'pay_link_url', 'pay_link_due_at', 'email', 'consent_text',
  'deadline_at', 'last_error', 'created_at', 'activated_at', 'charge_attempted_at', 'collected_at', 'closed_at',
] as const;
const POOL_COLUMNS = [
  'id', 'project_id', 'feature_id', 'status', 'collect_by', 'cap_cents', 'ratio_pct', 'per_pledge_cap_cents', 'ends_at', 'currency', 'rail', 'livemode',
  'checkout_ref', 'customer_ref', 'setup_ref', 'payment_method_ref', 'email', 'consent_text', 'invoice_due_days', 'invoice_grace_days', 'pay_link_days',
  'accepted_at', 'activated_at', 'closed_at', 'method_released_at', 'last_error', 'created_at',
] as const;
const FEATURE_PATCHABLE = ['status', 'hidden', 'goal_cents', 'deadline_at', 'terms', 'accepted_at', 'shipped_at', 'ship_url', 'charge_after', 'ship_outcome', 'closed_at', 'close_reason'] as const;

type SqlValue = string | number | null;
const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(', ');

/** Build "SET a = ?, b = ?" from a patch, allowing only known columns. */
function setClause(patch: Record<string, unknown>, allowed: readonly string[]) {
  const cols = Object.keys(patch).filter((k) => allowed.includes(k));
  const values = cols.map((c) => {
    const v = patch[c];
    return (typeof v === 'boolean' ? (v ? 1 : 0) : v && typeof v === 'object' ? JSON.stringify(v) : (v ?? null)) as SqlValue;
  });
  return { sql: cols.map((c) => `${c} = ?`).join(', '), values };
}

const toFunding = (r: Record<string, unknown> | undefined): FundingState | undefined =>
  r && ({ ...(r as unknown as FundingState), hidden: Boolean(r.hidden), terms: r.terms ? JSON.parse(String(r.terms)) : null });

/** The engine's storage on node:sqlite (plus the server's provider-event log). Plain SQL, Postgres-portable. */
export const sqliteStore: PledgeStore & { seenEvent(id: string): boolean; recordEvent(provider: string, id: string, type: string): boolean } = {
  getFeature(id) {
    return toFunding(
      db
        .prepare(
          `SELECT id, project_id, title, body, status, hidden, goal_cents, deadline_at, terms, accepted_at, shipped_at, ship_url, charge_after, ship_outcome, closed_at, close_reason
             FROM features WHERE id = ?`,
        )
        .get(id) as Record<string, unknown> | undefined,
    );
  },

  updateFeature(id, expectStatus, patch) {
    const set = setClause(patch, FEATURE_PATCHABLE);
    if (!set.sql || !expectStatus.length) return false;
    const r = db
      .prepare(`UPDATE features SET ${set.sql} WHERE id = ? AND status IN (${placeholders(expectStatus.length)})`)
      .run(...set.values, id, ...expectStatus);
    return Number(r.changes) > 0;
  },

  featuresPastDeadline(nowIso) {
    return (
      db
        // Strictly after: pledgers agreed to "on or before" the deadline, so it is still open at it.
        .prepare("SELECT id FROM features WHERE status = 'accepted' AND deadline_at IS NOT NULL AND deadline_at < ?")
        .all(nowIso) as { id: string }[]
    ).map((r) => r.id);
  },

  featuresToSettle(nowIso) {
    return (db.prepare("SELECT id FROM features WHERE status = 'shipping' AND charge_after IS NOT NULL AND charge_after <= ?").all(nowIso) as { id: string }[]).map((r) => r.id);
  },

  getPledge(id) {
    return db.prepare('SELECT * FROM pledges WHERE id = ?').get(id) as unknown as Pledge | undefined;
  },

  insertPledge(p) {
    const values = PLEDGE_COLUMNS.map((c) => (p as unknown as Record<string, SqlValue>)[c] ?? null);
    db.prepare(`INSERT INTO pledges (${PLEDGE_COLUMNS.join(', ')}) VALUES (${placeholders(PLEDGE_COLUMNS.length)})`).run(...values);
  },

  updatePledge(id, expect: PledgeExpect, patch) {
    const set = setClause(patch, PLEDGE_COLUMNS.filter((c) => c !== 'id'));
    if (!set.sql) return false;
    const where: string[] = ['id = ?'];
    const args: SqlValue[] = [id];
    if (expect.status) {
      if (!expect.status.length) return false;
      where.push(`status IN (${placeholders(expect.status.length)})`);
      args.push(...expect.status);
    }
    for (const col of ['rail', 'pay_link_ref', 'charge_attempted_at', 'deadline_at', 'accepted_at', 'invoice_claim'] as const) {
      if (!(col in expect)) continue;
      const v = expect[col];
      if (v === null) where.push(`${col} IS NULL`);
      else {
        where.push(`${col} = ?`);
        args.push(v as string);
      }
    }
    const r = db.prepare(`UPDATE pledges SET ${set.sql} WHERE ${where.join(' AND ')}`).run(...set.values, ...args);
    return Number(r.changes) > 0;
  },

  findPledges(q: PledgeQuery) {
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (q.featureId) {
      where.push('feature_id = ?');
      args.push(q.featureId);
    }
    if (q.status) {
      if (!q.status.length) return [];
      where.push(`status IN (${placeholders(q.status.length)})`);
      args.push(...q.status);
    }
    if (q.rail) {
      where.push('rail = ?');
      args.push(q.rail);
    }
    if (q.paymentRef) {
      where.push('payment_ref = ?');
      args.push(q.paymentRef);
    }
    if (q.createdBefore) {
      where.push('created_at <= ?');
      args.push(q.createdBefore);
    }
    if (q.poolId) {
      where.push('pool_id = ?');
      args.push(q.poolId);
    }
    const sql = `SELECT * FROM pledges ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, id`;
    return db.prepare(sql).all(...args) as unknown as Pledge[];
  },

  billingOf(pledgeId) {
    const r = db.prepare('SELECT legal_name, email, po_number, reference, address, tax_id_type, tax_id_value, revision, email_change_pending FROM billing_details WHERE pledge_id = ?').get(pledgeId) as
      | { legal_name: string; email: string; po_number: string | null; reference: string | null; address: string | null; tax_id_type: string | null; tax_id_value: string | null; revision: number; email_change_pending: number }
      | undefined;
    if (!r) return undefined;
    const b: BillingDetails = {
      name: r.legal_name,
      email: r.email,
      poNumber: r.po_number,
      reference: r.reference,
      address: r.address ? JSON.parse(r.address) : null,
      taxId: r.tax_id_type && r.tax_id_value ? { type: r.tax_id_type, value: r.tax_id_value } : null,
      revision: Number(r.revision ?? 0),
      holdForConfirmation: Boolean(r.email_change_pending),
    };
    return b;
  },

  getPool(id) {
    return db.prepare(`SELECT ${POOL_COLUMNS.join(', ')} FROM match_pools WHERE id = ?`).get(id) as unknown as MatchPool | undefined;
  },

  insertPool(p) {
    db.prepare(`INSERT INTO match_pools (${POOL_COLUMNS.join(', ')}) VALUES (${placeholders(POOL_COLUMNS.length)})`).run(...POOL_COLUMNS.map((c) => (p as unknown as Record<string, SqlValue>)[c] ?? null));
  },

  updatePool(id, expectStatus, patch) {
    const set = setClause(patch, POOL_COLUMNS.filter((c) => c !== 'id'));
    if (!set.sql || !expectStatus.length) return false;
    const r = db.prepare(`UPDATE match_pools SET ${set.sql} WHERE id = ? AND status IN (${placeholders(expectStatus.length)})`).run(...set.values, id, ...expectStatus);
    return Number(r.changes) > 0;
  },

  findPools(q) {
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (q.status) {
      if (!q.status.length) return [];
      where.push(`status IN (${placeholders(q.status.length)})`);
      args.push(...q.status);
    }
    if (q.projectId) {
      where.push('project_id = ?');
      args.push(q.projectId);
    }
    return db.prepare(`SELECT ${POOL_COLUMNS.join(', ')} FROM match_pools ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, id`).all(...args) as unknown as MatchPool[];
  },

  insertMatchPledge(p, lines) {
    // One transaction: the match, its lines and (invoice-funded) its billing details, or nothing.
    // The unique (pool_id, feature_id) index refuses a second match on the same item.
    db.exec('BEGIN');
    try {
      const values = PLEDGE_COLUMNS.map((c) => (p as unknown as Record<string, SqlValue>)[c] ?? null);
      const r = db.prepare(`INSERT INTO pledges (${PLEDGE_COLUMNS.join(', ')}) VALUES (${placeholders(PLEDGE_COLUMNS.length)}) ON CONFLICT DO NOTHING`).run(...values);
      if (!Number(r.changes)) {
        db.exec('ROLLBACK');
        return false;
      }
      const line = db.prepare('INSERT INTO match_lines (pool_id, match_pledge_id, pledge_id, counted_cents, matched_cents) VALUES (?, ?, ?, ?, ?)');
      for (const l of lines) line.run(l.pool_id, l.match_pledge_id, l.pledge_id, l.counted_cents, l.matched_cents);
      if (p.collect_by === 'invoice') {
        db.prepare(
          `INSERT INTO billing_details (pledge_id, legal_name, email, email_confirmed_at, po_number, reference, address, tax_id_type, tax_id_value, recognition_requested)
           SELECT ?, legal_name, email, email_confirmed_at, po_number, reference, address, tax_id_type, tax_id_value, 0 FROM match_pools WHERE id = ?`,
        ).run(p.id, p.pool_id);
      }
      db.exec('COMMIT');
      return true;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  },

  matchLines(q) {
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (q.poolId) (where.push('pool_id = ?'), args.push(q.poolId));
    if (q.matchPledgeId) (where.push('match_pledge_id = ?'), args.push(q.matchPledgeId));
    return db.prepare(`SELECT pool_id, match_pledge_id, pledge_id, counted_cents, matched_cents FROM match_lines ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`).all(...args) as unknown as MatchLine[];
  },

  findFeatures(q) {
    return (
      db
        .prepare(
          `SELECT id, project_id, title, body, status, hidden, goal_cents, deadline_at, terms, accepted_at, shipped_at, ship_url, charge_after, ship_outcome, closed_at, close_reason
             FROM features WHERE project_id = ? AND merged_into IS NULL ORDER BY created_at, id`,
        )
        .all(q.projectId) as Record<string, unknown>[]
    ).map((r) => toFunding(r)!);
  },

  recordEvent(provider, id, type) {
    const r = db
      .prepare('INSERT INTO provider_events (id, provider, type) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING')
      .run(id, provider, type);
    return Number(r.changes) > 0;
  },

  seenEvent(id) {
    return Boolean(db.prepare('SELECT 1 AS x FROM provider_events WHERE id = ?').get(id));
  },
};
