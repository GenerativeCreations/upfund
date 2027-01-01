import { db, uid } from '../db';
import { relatedFor } from '../duplicates';
import type { ExternalIssue } from '../trackers/plug';
import type { TrackerLink, TrackerRepo } from '../trackers/store';
import { onClosedHook } from './sync';
import { github } from './tracker';
import { appIdentity } from './app';

type Kind = 'ship' | 'decline' | 'merge' | 'hide' | 'note';

function record(link: TrackerLink, kind: Kind, o: { actor: string | null; permission: string | null; reason: string; details: Record<string, unknown> }) {
  // One open proposal per issue and kind: a second close event (webhook and poll) adds nothing.
  if (db.prepare("SELECT 1 AS x FROM tracker_proposals WHERE link_id = ? AND kind = ? AND state = 'open'").get(link.id, kind)) return null;
  const id = uid();
  db.prepare('INSERT INTO tracker_proposals (id, project_id, feature_id, link_id, kind, actor, actor_permission, reason, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    link.project_id,
    link.feature_id,
    link.id,
    kind,
    o.actor,
    o.permission,
    o.reason,
    JSON.stringify(o.details),
    new Date().toISOString(),
  );
  return id;
}

async function onClosed(tr: TrackerRepo, link: TrackerLink, _x: ExternalIssue, ctx: { via: string; sender?: string | null }): Promise<string | null> {
  if (!link.feature_id) return null;
  // Re-fetch: act on GitHub's state now, not on an event that may be stale or out of order.
  const fresh = await github.get(tr.repo, link.number);
  if (!fresh || fresh.state !== 'closed') return 'stale_event';
  db.prepare('UPDATE tracker_links SET state = ?, state_reason = ? WHERE id = ?').run(fresh.state, fresh.stateReason, link.id);
  const actor = fresh.closedBy ?? ctx.sender ?? null;
  const me = appIdentity();
  if (actor && me && actor === me.bot) return 'closed_by_upfund';
  const f = db.prepare('SELECT status, merged_into, hidden FROM features WHERE id = ?').get(link.feature_id) as { status: string; merged_into: string | null; hidden: number } | undefined;
  if (!f || f.merged_into || ['shipping', 'shipped', 'declined', 'expired'].includes(f.status)) return 'already_decided';
  const details = { issue: link.number, url: link.url, stateReason: fresh.stateReason, status: f.status };
  if (!actor) return record(link, 'note', { actor: null, permission: null, reason: 'closed_by_unknown', details }) && 'note';
  // M1: only someone with write access (or more) can close an issue into a proposal.
  const perm = await github.canWrite(tr.repo, actor);
  if (!perm.ok) {
    record(link, 'note', { actor, permission: perm.permission, reason: actor.toLowerCase() === (link.author ?? '').toLowerCase() ? 'closed_by_author' : 'closed_by_non_collaborator', details });
    return 'no_proposal';
  }
  const priced = f.status === 'accepted';
  let kind: Kind = 'note';
  let reason = `closed_${fresh.stateReason ?? 'without_reason'}`;
  const extra: Record<string, unknown> = {};
  if (fresh.stateReason === 'completed') {
    if (priced) kind = 'ship';
    else reason = 'completed_unpriced';
  } else if (fresh.stateReason === 'not_planned') kind = f.status === 'staged' ? 'hide' : 'decline';
  else if (fresh.stateReason === 'duplicate') {
    if (priced) kind = 'decline';
    else {
      kind = 'merge';
      // GitHub's event doesn't say a duplicate of what; the duplicates module suggests (by number).
      const best = (await relatedFor(link.feature_id)).find((l) => l.itemId !== link.feature_id && ['staged', 'roadmap', 'accepted'].includes(l.status));
      if (best) Object.assign(extra, { suggestInto: best.itemId, suggestNumber: best.number, score: best.score, tier: best.tier });
    }
  }
  const id = record(link, kind, { actor, permission: perm.permission, reason, details: { ...details, ...extra } });
  return id ? `proposed_${kind}` : 'already_proposed';
}

/** Reopened on GitHub: whatever its closing proposed no longer applies. */
function onReopened(link: TrackerLink) {
  db.prepare("UPDATE tracker_proposals SET state = 'superseded', decided_at = ? WHERE link_id = ? AND state = 'open'").run(new Date().toISOString(), link.id);
}

onClosedHook(onClosed, onReopened);

/**
 * The proposals on a project. One whose item was decided meanwhile (shipped, declined, merged) is
 * closed as done: the maintainer acted, here or elsewhere.
 */
export function proposals(projectId: string, state: 'open' | 'all' = 'open') {
  db.prepare(
    `UPDATE tracker_proposals SET state = 'done', decided_at = ? WHERE project_id = ? AND state = 'open' AND kind <> 'note'
       AND feature_id IN (SELECT id FROM features WHERE status IN ('shipping', 'shipped', 'declined', 'expired') OR merged_into IS NOT NULL OR (hidden = 1 AND status = 'staged'))`,
  ).run(new Date().toISOString(), projectId);
  const rows = db
    .prepare(
      `SELECT p.id, p.kind, p.state, p.actor, p.actor_permission, p.reason, p.details, p.created_at, p.feature_id, f.number AS item_number, f.status AS item_status
         FROM tracker_proposals p LEFT JOIN features f ON f.id = p.feature_id WHERE p.project_id = ? ${state === 'open' ? "AND p.state = 'open'" : ''} ORDER BY p.created_at DESC LIMIT 200`,
    )
    .all(projectId) as Record<string, unknown>[];
  return rows.map((r) => ({ ...r, details: r.details ? JSON.parse(String(r.details)) : {} }));
}

export function dismiss(id: string) {
  const r = db.prepare("UPDATE tracker_proposals SET state = 'dismissed', decided_at = ? WHERE id = ? AND state = 'open'").run(new Date().toISOString(), id);
  if (!Number(r.changes)) return { id, dismissed: false };
  return { id, dismissed: true };
}

