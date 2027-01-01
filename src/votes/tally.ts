/**
 * The batch that turns votes into public numbers, once per project per `publicCount.refresh`
 * (hourly by default), rather than on every vote: nobody can watch a number move to learn whether
 * their vote was held. The same pass promotes, archives, expires stale holds and forgets the keys
 * of requests that have closed.
 */
import { db } from '../db';
import { addDays, iso } from '../core';
import { durationMs } from './config';
import { projectVoting } from './index';
import { flag, logDecision, promote } from './moderation';
import '../trackers/store';

/** Held input that nobody released within this many days expires. It never releases itself. */
export const HOLD_DAYS = 30;

const run = (sql: string, ...args: (string | number | null)[]) => Number(db.prepare(sql).run(...args).changes);
const IN_PROJECT = 'feature_id IN (SELECT id FROM features WHERE project_id = ?)';
// A request stops taking input when it ends, is merged, archived or hidden; its keys go then.
const CLOSED =
  "project_id = ? AND vote_secret IS NOT NULL AND (status IN ('shipped', 'declined', 'expired') OR merged_into IS NOT NULL OR archived_at IS NOT NULL OR hidden = 1)";
/** Network and private-tab keys on votes older than this are cleared even while the request is open (security M11). */
export const KEY_DAYS = 90;

export function tally(projectId: string, now = new Date()) {
  const cfg = projectVoting(projectId);
  const out = { expired: 0, promoted: 0, flagged: 0, archived: 0 };

  const stale = iso(addDays(now, -HOLD_DAYS));
  out.expired += run(`UPDATE votes SET status = 'expired', decided_at = ? WHERE status = 'held' AND created_at < ? AND ${IN_PROJECT}`, iso(now), stale, projectId);
  out.expired += run(`UPDATE comments SET status = 'expired', decided_at = ? WHERE status = 'held' AND created_at < ? AND ${IN_PROJECT}`, iso(now), stale, projectId);

  // Interest is every vote, held ones included (so a hold is invisible); votes are counted ones.
  // Declared agents are their own figure, every one of their votes like interest (so their holds
  // are as quiet), and add to votes only when the maintainer turned that on (agentVotesCount).
  const agentCounted = cfg.agentVotesCount ? '' : ' AND v.agent_name IS NULL';
  run(
    `UPDATE features SET
       interest_count = (SELECT COUNT(*) FROM votes v WHERE v.feature_id = features.id AND v.agent_name IS NULL),
       vote_count = (SELECT COUNT(*) FROM votes v WHERE v.feature_id = features.id AND v.status IN ('counted', 'released')${agentCounted}),
       agent_votes = (SELECT COUNT(*) FROM votes v WHERE v.feature_id = features.id AND v.agent_name IS NOT NULL)
     WHERE project_id = ?`,
    projectId,
  );
  // `githubReactions: counted`: a synced issue's 👍 add to its votes (the maintainer chose that,
  // knowing they can't be de-duplicated against Upfund votes).
  if (cfg.githubReactions === 'counted') {
    const plus = '(SELECT COALESCE(SUM(l.plus_ones), 0) FROM tracker_links l WHERE l.feature_id = features.id AND l.labelled = 1)';
    run(`UPDATE features SET vote_count = vote_count + ${plus}, interest_count = interest_count + ${plus} WHERE project_id = ?`, projectId);
  }

  // The vote threshold. With auto-promotion off (the v1 default) a request that reaches it is
  // flagged for the maintainer, once. With it on, it is promoted, unreviewed, within the weekly
  // cap; one the maintainer sent back is never promoted automatically again.
  if (cfg.promoteAtVotes !== null) {
    const used = cfg.autoPromote
      ? Number((db.prepare("SELECT COUNT(*) AS n FROM decisions WHERE project_id = ? AND action = 'promote' AND actor = 'auto' AND created_at >= ?").get(projectId, iso(addDays(now, -7))) as { n: number }).n)
      : 0;
    const due = db
      .prepare(
        `SELECT id FROM features f WHERE project_id = ? AND status = 'staged' AND hidden = 0 AND merged_into IS NULL AND archived_at IS NULL AND vote_count >= ?
           AND flagged_at IS NULL AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.subject_id = f.id AND d.action = 'unpromote')
         ORDER BY vote_count DESC, created_at LIMIT ?`,
      )
      .all(projectId, cfg.promoteAtVotes, cfg.autoPromote ? Math.max(0, cfg.maxAutoPromotionsPerWeek - used) : 10_000) as { id: string }[];
    for (const f of due) {
      if (cfg.autoPromote) (promote(f.id, 'auto', now), out.promoted++);
      else if (flag(f.id, now)) out.flagged++;
    }
  }

  // The abandon band (no money, fewer counted votes than the band threshold), quiet for
  // archiveAfterDays, leaves the lists.
  // Only requests nobody has priced: an accepted one has its own deadline.
  const quiet = iso(addDays(now, -cfg.archiveAfterDays));
  const abandoned = db
    .prepare(
      `SELECT id, status, interest_count FROM features f WHERE project_id = ? AND status IN ('staged', 'roadmap') AND hidden = 0 AND merged_into IS NULL
         AND archived_at IS NULL AND vote_count < ? AND created_at < ? AND COALESCE(promoted_at, created_at) < ?
         AND NOT EXISTS (SELECT 1 FROM votes v WHERE v.feature_id = f.id AND v.created_at >= ?)
         AND NOT EXISTS (SELECT 1 FROM comments c WHERE c.feature_id = f.id AND c.created_at >= ?)`,
    )
    .all(projectId, cfg.bandVotesThreshold, quiet, quiet, quiet, quiet) as { id: string; status: string; interest_count: number }[];
  for (const f of abandoned) {
    run('UPDATE features SET archived_at = ? WHERE id = ?', iso(now), f.id);
    logDecision({ projectId, featureId: f.id, subject: 'request', subjectId: f.id, action: 'archive', actor: 'auto', signals: { status: f.status, interest: f.interest_count, quiet_days: cfg.archiveAfterDays }, now });
    out.archived++;
  }

  // A closed or merged request forgets its secret and every key made with it.
  run(`UPDATE votes SET profile_key = NULL, network_key = NULL, network_site = NULL, network_block = NULL WHERE feature_id IN (SELECT id FROM features WHERE ${CLOSED})`, projectId);
  run(`UPDATE comments SET network_key = NULL, network_site = NULL, network_block = NULL WHERE feature_id IN (SELECT id FROM features WHERE ${CLOSED})`, projectId);
  run(`UPDATE features SET vote_secret = NULL WHERE ${CLOSED}`, projectId);

  const old = iso(addDays(now, -KEY_DAYS));
  run(`UPDATE votes SET profile_key = NULL, network_key = NULL, network_site = NULL, network_block = NULL WHERE created_at < ? AND ${IN_PROJECT}`, old, projectId);
  run(`UPDATE comments SET network_key = NULL, network_site = NULL, network_block = NULL WHERE created_at < ? AND ${IN_PROJECT}`, old, projectId);

  run('UPDATE projects SET tallied_at = ? WHERE id = ?', iso(now), projectId);
  return out;
}

/** Tally a project if its refresh interval has passed since the last one. */
export function tallyIfDue(projectId: string, now = new Date()) {
  const last = (db.prepare('SELECT tallied_at FROM projects WHERE id = ?').get(projectId) as { tallied_at: string | null } | undefined)?.tallied_at;
  if (last && now.getTime() - Date.parse(last) < durationMs(projectVoting(projectId).publicCount.refresh)) return null;
  return tally(projectId, now);
}

export function tallyAll(now = new Date(), force = false) {
  const ids = (db.prepare('SELECT id FROM projects').all() as { id: string }[]).map((p) => p.id);
  return ids.map((id) => (force ? tally(id, now) : tallyIfDue(id, now))).filter(Boolean);
}
