/**
 * A board's delivery track record: one factual line built only from this board's own pledge and
 * item records, for example "Shipped 7 of 9 funded items · median 18 days from opening pledges to
 * shipping · 0 pledges charged without a ship link".
 *
 * Definitions (so the numbers can be checked by hand against the audit):
 *   - A **funded item** is one the maintainer priced (accepted_at set) that got at least one pledge
 *     with a saved payment method, in the mode the board shows (live or test, like its money). A
 *     pledge its own funder canceled doesn't make an item funded.
 *   - It **counts** once it has an outcome: shipped, declined, or past its deadline (expired). Items
 *     still open for pledges, or inside a ship's undo window, aren't counted either way yet.
 *   - Hidden and archived items count too, so tidying the board can't tidy the record.
 *   - **Days to ship** run from accepted_at (pledges open) to shipped_at; the median of whole days.
 *   - **Charged without a ship link** counts every pledge that was charged or charge-attempted on an
 *     item that is not shipped with a release link. The engine only charges on ship, so this should
 *     always be 0; it is computed, not assumed, and shown either way.
 *
 * No outcome yet means no record: `null`, and the board says nothing rather than show zeros.
 * The wording is fixed here, not a message ID the copy setting can rename: it is a factual claim.
 */
import { db } from '../db';
import { shareRecord } from '../claims/share';
import { COLLECTED_CENTS_SQL, engine } from './index';

export interface TrackRecord {
  /** Funded items with an outcome (shipped + released). */
  funded: number;
  shipped: number;
  /** Declined or past the deadline: every pledge released. */
  released: number;
  declined: number;
  expired: number;
  /** Median whole days from opening pledges to shipping; null when nothing funded has shipped. */
  median_days_to_ship: number | null;
  /** Pledges charged (or charge-attempted) on an item not shipped with a release link. */
  charged_without_ship_link: number;
  /** Builders' shares on shipped items (src/claims/share.ts): owed before card fees, what the maintainer says they paid, and builders who asked the reviewer. Absent before the first. */
  builders_owed_cents?: number;
  builders_paid_cents?: number;
  builder_questions?: number;
  builder_questions_open?: number;
  /** The same, as one plain sentence for a page, the CLI or an agent. */
  line: string;
}

/** Statuses a charge has touched: anything past "saved". */
const CHARGED = "('charging', 'collected', 'action_required', 'unpaid', 'disputed', 'refunded')";

const DAY = 86_400_000;

/** The median of whole numbers, rounded to a whole number (the mean of the middle two when even). */
export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

const usd = (c: number) => `$${(c / 100).toFixed(c % 100 ? 2 : 0)}`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function recordLine(r: Omit<TrackRecord, 'line'>): string {
  const parts = [`Shipped ${r.shipped} of ${plural(r.funded, 'funded item', 'funded items')}`];
  if (r.median_days_to_ship !== null) {
    parts.push(r.median_days_to_ship === 0 ? 'median under a day from opening pledges to shipping' : `median ${plural(r.median_days_to_ship, 'day', 'days')} from opening pledges to shipping`);
  }
  parts.push(`${plural(r.charged_without_ship_link, 'pledge', 'pledges')} charged without a ship link`);
  if (r.builders_owed_cents) parts.push(`${usd(r.builders_paid_cents ?? 0)} paid to builders of ${usd(r.builders_owed_cents)} owed before card fees`);
  if (r.builder_questions) parts.push(`${plural(r.builder_questions, 'builder', 'builders')} asked the reviewer for a decision${r.builder_questions_open ? ` (${r.builder_questions_open} waiting)` : ''}`);
  return parts.join(' · ');
}

/** The record for one project, or null when no funded item has an outcome yet. */
export function trackRecord(projectId: string, live = engine.liveNow()): TrackRecord | null {
  const funded = db
    .prepare(
      `SELECT f.id, f.status, f.accepted_at, f.shipped_at
         FROM features f
        WHERE f.project_id = ? AND f.merged_into IS NULL AND f.accepted_at IS NOT NULL
          AND f.status IN ('shipped', 'declined', 'expired')
          AND EXISTS (SELECT 1 FROM pledges p WHERE p.feature_id = f.id AND p.livemode = ? AND p.payment_method_ref IS NOT NULL AND p.pool_id IS NULL
                        AND COALESCE(p.last_error, '') <> 'funder_canceled')`,
    )
    .all(projectId, live) as { id: string; status: string; accepted_at: string; shipped_at: string | null }[];
  if (!funded.length) return null;

  const shipped = funded.filter((f) => f.status === 'shipped');
  const days = shipped
    .filter((f) => f.shipped_at)
    .map((f) => Math.max(0, Math.floor((Date.parse(f.shipped_at!) - Date.parse(f.accepted_at)) / DAY)))
    .filter((n) => Number.isFinite(n));
  const wrong = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM pledges p JOIN features f ON f.id = p.feature_id
            WHERE f.project_id = ? AND p.livemode = ?
              AND (p.charge_attempted_at IS NOT NULL OR p.status IN ${CHARGED})
              AND NOT (f.status = 'shipped' AND f.ship_url IS NOT NULL)`,
        )
        .get(projectId, live) as { n: number }
    ).n,
  );
  const declined = funded.filter((f) => f.status === 'declined').length;
  const expired = funded.filter((f) => f.status === 'expired').length;
  const r = {
    funded: funded.length,
    shipped: shipped.length,
    released: declined + expired,
    declined,
    expired,
    median_days_to_ship: median(days),
    charged_without_ship_link: wrong,
    ...shareRecord(projectId, live, COLLECTED_CENTS_SQL(live)),
  };
  return { ...r, line: recordLine(r) };
}
