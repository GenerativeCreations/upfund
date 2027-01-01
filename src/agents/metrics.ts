/**
 * The agent demand test, in counts: what agents that declared themselves asked for and voted on,
 * and how pledge links they drafted fared (opened, started, saved) beside every pledge. Per item,
 * per period and per declared agent name. Counts only: no amounts per person, no addresses, no
 * emails. Pledges are counted in the board's current mode (live or test), never mixed.
 */
import { CoreError } from '../core';
import { db } from '../db';
import { engine } from '../pledges';

export type Period = 'day' | 'week' | 'month';

export function bucket(isoTime: string, period: Period): string {
  if (period === 'day') return isoTime.slice(0, 10);
  if (period === 'month') return isoTime.slice(0, 7);
  const d = new Date(isoTime.slice(0, 10) + 'T00:00:00Z');
  const dow = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dow); // the Thursday of this ISO week decides its year
  const year = d.getUTCFullYear();
  const week = Math.ceil(((d.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

interface Counts {
  agent_requests: number;
  agent_votes: number;
  drafts_opened: number;
  draft_pledges_started: number;
  draft_pledges_saved: number;
  pledges_started: number;
  pledges_saved: number;
}
const zero = (): Counts => ({ agent_requests: 0, agent_votes: 0, drafts_opened: 0, draft_pledges_started: 0, draft_pledges_saved: 0, pledges_started: 0, pledges_saved: 0 });

export function agentMetrics(slug: string, period: Period = 'week', since?: string) {
  const p = db.prepare('SELECT id, slug FROM projects WHERE slug = ?').get(slug) as { id: string; slug: string } | undefined;
  if (!p) throw new CoreError(404, 'project_not_found');
  const from = since ?? '0000';
  const live = engine.liveNow() ? 1 : 0;

  // One row per event: when, which item, which kind, which agent (if any).
  type Ev = { at: string; item: string; agent: string | null; kind: keyof Counts };
  const events: Ev[] = [];
  const add = (kind: keyof Counts, rows: { at: string; item: string; agent: string | null }[]) => rows.forEach((r) => events.push({ ...r, kind }));
  add(
    'agent_requests',
    db.prepare('SELECT created_at AS at, id AS item, agent_name AS agent FROM features WHERE project_id = ? AND agent_name IS NOT NULL AND created_at >= ?').all(p.id, from) as never,
  );
  add(
    'agent_votes',
    db
      .prepare('SELECT v.created_at AS at, v.feature_id AS item, v.agent_name AS agent FROM votes v JOIN features f ON f.id = v.feature_id WHERE f.project_id = ? AND v.agent_name IS NOT NULL AND v.created_at >= ?')
      .all(p.id, from) as never,
  );
  add('drafts_opened', db.prepare("SELECT created_at AS at, feature_id AS item, agent_name AS agent FROM agent_events WHERE project_id = ? AND kind = 'draft_opened' AND created_at >= ?").all(p.id, from) as never);
  const pledges = db
    .prepare(
      `SELECT pl.created_at AS at, pl.activated_at AS saved_at, pl.feature_id AS item, pl.agent_name AS agent, pl.origin
         FROM pledges pl JOIN features f ON f.id = pl.feature_id WHERE f.project_id = ? AND pl.livemode = ? AND pl.created_at >= ? AND pl.collect_by = 'card' AND pl.pool_id IS NULL`,
    )
    .all(p.id, live, from) as { at: string; saved_at: string | null; item: string; agent: string | null; origin: string | null }[];
  for (const pl of pledges) {
    const fromDraft = pl.origin === 'agent_draft';
    events.push({ at: pl.at, item: pl.item, agent: fromDraft ? pl.agent : null, kind: 'pledges_started' });
    if (fromDraft) events.push({ at: pl.at, item: pl.item, agent: pl.agent, kind: 'draft_pledges_started' });
    // Saved is counted in the period the card was saved.
    if (pl.saved_at) {
      events.push({ at: pl.saved_at, item: pl.item, agent: null, kind: 'pledges_saved' });
      if (fromDraft) events.push({ at: pl.saved_at, item: pl.item, agent: pl.agent, kind: 'draft_pledges_saved' });
    }
  }

  const totals = zero();
  const byItem = new Map<string, Counts>();
  const byPeriod = new Map<string, Counts>();
  const byAgent = new Map<string, Counts>();
  const bump = (m: Map<string, Counts>, k: string, kind: keyof Counts) => {
    if (!m.has(k)) m.set(k, zero());
    m.get(k)![kind]++;
  };
  for (const e of events) {
    totals[e.kind]++;
    bump(byItem, e.item, e.kind);
    bump(byPeriod, bucket(e.at, period), e.kind);
    if (e.agent) bump(byAgent, e.agent, e.kind);
  }

  const info = new Map(
    (
      db.prepare(`SELECT id, number, title, status, source, reviewed_at, accepted_at FROM features WHERE id IN (${[...byItem.keys()].map(() => '?').join(',') || "''"})`).all(...byItem.keys()) as {
        id: string;
      }[]
    ).map((r) => [r.id, r]),
  );
  const items = [...byItem.entries()]
    .map(([id, c]) => ({ ...(info.get(id) ?? { id }), ...c }))
    .sort((a, b) => b.agent_votes + b.drafts_opened + b.agent_requests - (a.agent_votes + a.drafts_opened + a.agent_requests) || b.pledges_started - a.pledges_started)
    .slice(0, 100);
  const periods = [...byPeriod.entries()].sort(([a], [b]) => (a < b ? 1 : -1)).slice(0, 52).map(([key, c]) => ({ period: key, ...c }));
  const agents = [...byAgent.entries()].sort(([, a], [, b]) => b.agent_votes + b.agent_requests - (a.agent_votes + a.agent_requests)).slice(0, 50).map(([name, c]) => ({ name, ...c }));
  return { project: p.slug, period, since: since ?? null, livemode: Boolean(live), totals, periods, items, agents };
}
