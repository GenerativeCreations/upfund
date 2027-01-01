/**
 * The maintainer's decisions about votes, comments and requests, and the log they leave. Every
 * decision is logged with its signals (never a raw address): labelled data that builds itself.
 */
import { db, inTransaction, uid } from '../db';
import { CoreError, iso } from '../core';
import { engine } from '../pledges';
import { LIMITS } from '../config';

type Subject = 'vote' | 'comment' | 'request' | 'pull' | 'claim';
/** Who made a decision. Only 'maintainer' is ground truth for training (security M3). */
export type Actor = 'maintainer' | 'triage' | 'auto' | 'public';
const get = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as T | undefined;

/** `actor` is required: a default here once labelled agents' calls as the maintainer's (security M3). */
export function logDecision(d: { projectId: string; featureId: string | null; subject: Subject; subjectId: string; action: string; actor: Actor; signals?: unknown; now?: Date }) {
  db.prepare('INSERT INTO decisions (id, project_id, feature_id, subject, subject_id, action, actor, signals, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    uid(),
    d.projectId,
    d.featureId,
    d.subject,
    d.subjectId,
    d.action,
    d.actor,
    d.signals === undefined ? null : JSON.stringify(d.signals),
    iso(d.now ?? new Date()),
  );
}

interface Request {
  id: string;
  project_id: string;
  status: string;
  source: string;
  hidden: number;
  merged_into: string | null;
  archived_at: string | null;
  vote_count: number;
  interest_count: number;
}
function request(id: string): Request {
  const f = get<Request>('SELECT id, project_id, status, source, hidden, merged_into, archived_at, vote_count, interest_count FROM features WHERE id = ?', id);
  if (!f) throw new CoreError(404, 'feature_not_found');
  return f;
}
const facts = (f: Request) => ({ status: f.status, votes: f.vote_count, interest: f.interest_count });

// ─── Held votes and comments ──────────────────────────────────────────────────────────────────

/**
 * Held input on a project, oldest first, with its reasons, for the maintainer only: votes,
 * comments, and community requests held for instruction-like text (with what cleaning found).
 */
export function holds(projectId: string) {
  const q = (table: string, extra: string) =>
    db
      .prepare(
        `SELECT x.id, x.feature_id, f.title AS feature_title, x.reasons, x.signals, x.created_at${extra}
           FROM ${table} x JOIN features f ON f.id = x.feature_id
          WHERE f.project_id = ? AND x.status = 'held' ORDER BY x.created_at LIMIT 500`,
      )
      .all(projectId) as { reasons: string | null; signals: string | null; suspect?: string | null }[];
  const shape = <T extends { reasons: string | null; signals: string | null; suspect?: string | null }>(rows: T[]) =>
    rows.map((r) => ({ ...r, reasons: r.reasons?.split(',') ?? [], signals: r.signals ? JSON.parse(r.signals) : {}, ...(r.suspect !== undefined ? { suspect: r.suspect ? JSON.parse(r.suspect) : [] } : {}) }));
  const requests = (
    db
      .prepare(
        `SELECT id, number, title, body, differs_from, suspect, held_reasons, created_at FROM features
          WHERE project_id = ? AND held_reasons IS NOT NULL AND hidden = 0 ORDER BY created_at LIMIT 500`,
      )
      .all(projectId) as { suspect: string | null; held_reasons: string; differs_from: string | null }[]
  ).map(({ held_reasons, suspect, differs_from, ...r }) => ({
    ...r,
    reasons: held_reasons.split(','),
    suspect: suspect ? JSON.parse(suspect) : [],
    differs_from: differs_from ? JSON.parse(differs_from) : [],
  }));
  return { votes: shape(q('votes', '')), comments: shape(q('comments', ', x.author, x.body, x.suspect')), requests };
}

/**
 * Release (count / show) or reject held votes, comments or requests, in bulk: by ids, or every
 * hold on the project with a given reason. Held input never releases itself.
 */
export function decideHolds(projectId: string, kind: 'vote' | 'comment' | 'request', action: 'release' | 'reject', pick: { ids?: string[]; reason?: string }, now = new Date(), actor: Actor = 'maintainer') {
  const picked = (id: string, reasons: string | null) => (pick.ids ? pick.ids.includes(id) : pick.reason ? (reasons ?? '').split(',').includes(pick.reason) : false);
  let n = 0;
  if (kind === 'request') {
    const rows = (db.prepare('SELECT id, held_reasons, suspect FROM features WHERE project_id = ? AND held_reasons IS NOT NULL AND hidden = 0').all(projectId) as {
      id: string;
      held_reasons: string;
      suspect: string | null;
    }[]).filter((r) => picked(r.id, r.held_reasons));
    for (const r of rows) {
      const sql =
        action === 'release'
          ? 'UPDATE features SET held_reasons = NULL WHERE id = ? AND held_reasons IS NOT NULL'
          : 'UPDATE features SET hidden = 1, hidden_by = ? WHERE id = ? AND held_reasons IS NOT NULL AND hidden = 0';
      if (!Number((action === 'release' ? db.prepare(sql).run(r.id) : db.prepare(sql).run(hiderOf(actor), r.id)).changes)) continue;
      n++;
      logDecision({ projectId, featureId: r.id, subject: 'request', subjectId: r.id, action, actor, signals: { reasons: r.held_reasons.split(','), suspect: r.suspect ? JSON.parse(r.suspect) : [] }, now });
    }
    return { [action === 'release' ? 'released' : 'rejected']: n };
  }
  const table = kind === 'vote' ? 'votes' : 'comments';
  // A rejected comment is final (security N2): not `hidden`, which unhide reverses.
  const to = action === 'release' ? (kind === 'vote' ? 'released' : 'visible') : 'rejected';
  const rows = (
    db
      .prepare(`SELECT x.id, x.feature_id, x.reasons, x.signals FROM ${table} x JOIN features f ON f.id = x.feature_id WHERE f.project_id = ? AND x.status = 'held'`)
      .all(projectId) as { id: string; feature_id: string; reasons: string | null; signals: string | null }[]
  ).filter((r) => picked(r.id, r.reasons));
  for (const r of rows) {
    if (!Number(db.prepare(`UPDATE ${table} SET status = ?, decided_at = ? WHERE id = ? AND status = 'held'`).run(to, iso(now), r.id).changes)) continue;
    n++;
    const signals = { reasons: r.reasons?.split(',') ?? [], ...(r.signals ? JSON.parse(r.signals) : {}) };
    logDecision({ projectId, featureId: r.feature_id, subject: kind, subjectId: r.id, action, actor, signals, now });
  }
  return { [action === 'release' ? 'released' : 'rejected']: n };
}

/**
 * Who a hide is recorded against. Only an agent's own hide is marked `triage`, and only that one
 * may it undo on its own (security N2): anything else (the maintainer, a rejected hold) is theirs.
 */
const hiderOf = (actor: Actor) => (actor === 'triage' ? 'triage' : 'maintainer');

/**
 * The tier an unhide needs: none when the agent is undoing its own hide, a click when the
 * maintainer hid it (or nobody knows who did). The agent can't reverse the maintainer's decision.
 */
export function unhideTier(subject: 'comment' | 'request', id: string): 'none' | 'confirm' {
  const r = (subject === 'comment'
    ? get<{ hidden: number; hidden_by: string | null }>("SELECT CASE WHEN status = 'hidden' THEN 1 ELSE 0 END AS hidden, hidden_by FROM comments WHERE id = ?", id)
    : get<{ hidden: number; hidden_by: string | null }>('SELECT hidden, hidden_by FROM features WHERE id = ?', id));
  return r && Number(r.hidden) && r.hidden_by !== 'triage' ? 'confirm' : 'none';
}

/** Hide or show a comment the public can see. A rejected comment is final: this never shows one. */
export function hideComment(commentId: string, hidden: boolean, actor: Actor, now = new Date()) {
  const c = get<{ feature_id: string; status: string; project_id: string }>(
    'SELECT c.feature_id, c.status, f.project_id FROM comments c JOIN features f ON f.id = c.feature_id WHERE c.id = ?',
    commentId,
  );
  if (!c) throw new CoreError(404, 'comment_not_found');
  const [from, to] = hidden ? ['visible', 'hidden'] : ['hidden', 'visible'];
  if (!Number(db.prepare('UPDATE comments SET status = ?, hidden_by = ?, decided_at = ? WHERE id = ? AND status = ?').run(to, hidden ? hiderOf(actor) : null, iso(now), commentId, from).changes)) {
    throw new CoreError(409, 'comment_not_' + from);
  }
  logDecision({ projectId: c.project_id, featureId: c.feature_id, subject: 'comment', subjectId: commentId, action: hidden ? 'hide' : 'unhide', actor, now });
  return { id: commentId, status: to };
}

// ─── Requests ─────────────────────────────────────────────────────────────────────────────────

/** Hidden requests stay in the database and on /admin, off every public list. */
export function hideRequest(id: string, hidden: boolean, actor: Actor, now = new Date()) {
  const f = request(id);
  // Hiding again never downgrades the maintainer's hide to the agent's.
  if (hidden) db.prepare("UPDATE features SET hidden = 1, hidden_by = CASE WHEN hidden = 1 AND COALESCE(hidden_by, 'maintainer') = 'maintainer' THEN 'maintainer' ELSE ? END WHERE id = ?").run(hiderOf(actor), id);
  else db.prepare('UPDATE features SET hidden = 0, hidden_by = NULL WHERE id = ?').run(id);
  logDecision({ projectId: f.project_id, featureId: id, subject: 'request', subjectId: id, action: hidden ? 'hide' : 'unhide', actor, signals: facts(f), now });
  return { id, hidden };
}

export function promote(id: string, actor: Actor = 'maintainer', now = new Date()) {
  const f = request(id);
  const reviewed = actor === 'maintainer';
  const r = db
    .prepare(
      `UPDATE features SET status = 'roadmap', promoted_at = ?, promoted_by = ?, flagged_at = NULL,
              reviewed_at = CASE WHEN ? = 1 THEN ? ELSE reviewed_at END, reviewed_by = CASE WHEN ? = 1 THEN 'maintainer' ELSE reviewed_by END
        WHERE id = ? AND status = 'staged' AND hidden = 0 AND merged_into IS NULL`,
    )
    .run(iso(now), actor, reviewed ? 1 : 0, iso(now), reviewed ? 1 : 0, id);
  if (!Number(r.changes)) throw new CoreError(409, 'not_staged', { status: f.status });
  logDecision({ projectId: f.project_id, featureId: id, subject: 'request', subjectId: id, action: 'promote', actor, signals: facts(f), now });
  return { id, status: 'roadmap', reviewed };
}

/**
 * The maintainer confirms (and may reword) a request's title and text: from now on its words may
 * reach the vetted surfaces. An agent can't do this; it can only propose the edit.
 */
export function review(id: string, edits: { title?: unknown; body?: unknown } = {}, actor: Actor = 'maintainer', now = new Date()) {
  if (actor !== 'maintainer') throw new CoreError(403, 'review_needs_the_maintainer');
  const f = request(id);
  const title = edits.title === undefined ? null : String(edits.title).trim();
  const body = edits.body === undefined ? undefined : String(edits.body ?? '').trim() || null;
  if (title !== null && (!title || title.length > LIMITS.title)) throw new CoreError(400, 'title_invalid', { max: LIMITS.title });
  if (typeof body === 'string' && body.length > LIMITS.body) throw new CoreError(400, 'body_too_long', { max: LIMITS.body });
  db.prepare(
    `UPDATE features SET reviewed_at = ?, reviewed_by = 'maintainer', title = COALESCE(?, title), body = CASE WHEN ? = 1 THEN ? ELSE body END WHERE id = ?`,
  ).run(iso(now), title, body === undefined ? 0 : 1, body ?? null, id);
  logDecision({ projectId: f.project_id, featureId: id, subject: 'request', subjectId: id, action: 'review', actor, signals: { ...facts(f), retitled: title !== null, rewritten: body !== undefined }, now });
  return { id, reviewed: true };
}

/** The vote threshold with auto-promotion off (or an agent's call): the request waits for the maintainer, once. */
export function flag(id: string, now = new Date(), actor: Actor = 'auto') {
  const f = request(id);
  if (!Number(db.prepare("UPDATE features SET flagged_at = ? WHERE id = ? AND status = 'staged' AND flagged_at IS NULL").run(iso(now), id).changes)) return false;
  logDecision({ projectId: f.project_id, featureId: id, subject: 'request', subjectId: id, action: 'flag', actor, signals: facts(f), now });
  return true;
}

/** Undo a promotion while nothing is priced. Auto-promotion then leaves this request alone. */
export function unpromote(id: string, actor: Actor, now = new Date()) {
  const f = request(id);
  const r = db.prepare("UPDATE features SET status = 'staged', promoted_at = NULL, promoted_by = NULL WHERE id = ? AND status = 'roadmap' AND source = 'visitor'").run(id);
  if (!Number(r.changes)) throw new CoreError(409, 'not_a_promoted_request', { status: f.status });
  logDecision({ projectId: f.project_id, featureId: id, subject: 'request', subjectId: id, action: 'unpromote', actor, signals: facts(f), now });
  return { id, status: 'staged' };
}

/**
 * Merge a duplicate into another request: its votes and comments carry over (a browser that voted
 * on both keeps one vote), and it leaves the public lists. Never once it is priced (core rule).
 */
export function merge(id: string, intoId: string, now = new Date(), actor: Actor = 'maintainer', shown?: { score: number; tier: string }) {
  const f = request(id);
  const into = request(intoId);
  if (id === intoId || f.project_id !== into.project_id) throw new CoreError(400, 'merge_target_invalid');
  if (!['staged', 'roadmap', 'accepted'].includes(into.status) || into.hidden) throw new CoreError(409, 'merge_target_closed');
  const moved = inTransaction(() => {
    engine.mergeFeature(id, now); // the core refuses a priced request: decline it instead
    // The guards' keys belong to the duplicate's secret and mean nothing under the target's.
    const n = db
      .prepare(
        `UPDATE votes SET feature_id = ?, profile_key = NULL, network_key = NULL, network_site = NULL, network_block = NULL
          WHERE feature_id = ? AND browser_token NOT IN (SELECT browser_token FROM votes WHERE feature_id = ?)`,
      )
      .run(intoId, id, intoId).changes;
    db.prepare('UPDATE comments SET feature_id = ?, network_key = NULL, network_site = NULL, network_block = NULL WHERE feature_id = ?').run(intoId, id);
    db.prepare('UPDATE features SET merged_into = ? WHERE id = ?').run(intoId, id);
    logDecision({ projectId: f.project_id, featureId: id, subject: 'request', subjectId: id, action: 'merge', actor, signals: { ...facts(f), into: intoId, votes_moved: Number(n), ...(shown ? { shown } : {}) }, now });
    return n;
  });
  return { id, merged_into: intoId, votes_moved: Number(moved) };
}

/**
 * The maintainer (or an agent) says two requests the matcher linked are different. Logged with
 * the score that was shown, so the log says how often the matcher is wrong.
 */
export function keepSeparate(id: string, otherId: string, actor: Actor = 'maintainer', shown?: { score: number; tier: string }, now = new Date()) {
  const f = request(id);
  const other = request(otherId);
  if (id === otherId || f.project_id !== other.project_id) throw new CoreError(400, 'pair_invalid');
  logDecision({ projectId: f.project_id, featureId: id, subject: 'request', subjectId: id, action: 'keep_separate', actor, signals: { other: otherId, ...(shown ? { shown } : {}) }, now });
  return { id, other: otherId, kept: true };
}

/** Bring an archived request back onto its list. */
export function restore(id: string, actor: Actor, now = new Date()) {
  const f = request(id);
  if (!f.archived_at) throw new CoreError(409, 'not_archived');
  db.prepare('UPDATE features SET archived_at = NULL WHERE id = ?').run(id);
  logDecision({ projectId: f.project_id, featureId: id, subject: 'request', subjectId: id, action: 'restore', actor, signals: facts(f), now });
  return { id, archived: false };
}

export const decisions = (projectId: string, limit = 200) =>
  (db.prepare('SELECT * FROM decisions WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(projectId, limit) as { signals: string | null }[]).map((d) => ({
    ...d,
    signals: d.signals ? JSON.parse(d.signals) : null,
  }));
