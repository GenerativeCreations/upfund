/**
 * The maintainer's verdicts on pull requests Upfund triaged (held, possible duplicate, or linked):
 * a real duplicate (of which one), spam, or fine. Each is a label in the decision log with the
 * maintainer as the labeller (security M3: only 'maintainer' is ground truth). An agent can only
 * propose one (confirm tier); the maintainer's click, directly or on the confirm, is what records it.
 *
 * What a verdict changes now, and nothing else (nothing is ever closed):
 *   fine       Upfund's own label comes off the pull request, through the outbox, and triage
 *              doesn't put it back on a later commit;
 *   spam       it stays held;
 *   duplicate  the two pull requests are linked (shown on both).
 * Undo flips the latest verdict back (a removed label goes back on) and records the flip.
 *
 * `verdictsOf` is the labelled history for a future classifier or few-shot prompt: each verdict with
 * the signals triage saw when it was given. Titles and logins are strangers' words: returned as
 * untrusted data by the op, never stored in the decision log.
 */
import { CoreError } from '../core';
import { addSequence, db, NEXT_SEQ, uid } from '../db';
import { logDecision } from '../votes/moderation';
import { enqueue, registerRunner } from '../trackers/outbox';
import { settingsOf, trackerRepo } from '../trackers/store';
import { can } from './app';
import { removeLabel } from './tracker';
import type { Signals } from './pulls';

db.exec(`
  CREATE TABLE IF NOT EXISTS pull_verdicts (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    verdict TEXT NOT NULL,
    of_number INTEGER,
    via TEXT NOT NULL,
    signals TEXT NOT NULL,
    label_removed TEXT,
    created_at TEXT NOT NULL,
    undone_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_pull_verdicts_pr ON pull_verdicts(repo, number, created_at);
`);
addSequence('pull_verdicts');

export type Verdict = 'duplicate' | 'spam' | 'fine';
export const VERDICTS: readonly Verdict[] = ['duplicate', 'spam', 'fine'];
const UPFUND_LABELS = ['upfund:held', 'upfund:possible-duplicate'];

interface TriageRow {
  project_id: string;
  repo: string;
  number: number;
  signals: string;
  label: string | null;
  author_association: string | null;
  state: string;
}
interface VerdictRow {
  id: string;
  project_id: string;
  repo: string;
  number: number;
  verdict: Verdict;
  of_number: number | null;
  via: string;
  signals: string;
  label_removed: string | null;
  created_at: string;
  undone_at: string | null;
}

const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const repoOf = (projectId: string) => {
  const tr = trackerRepo(projectId);
  if (!tr) throw new CoreError(409, 'sync_off', { hint: 'Turn on issue sync for this project in Settings → GitHub first.' });
  return tr;
};
const triaged = (repo: string, number: number) =>
  db.prepare('SELECT project_id, repo, number, signals, label, author_association, state FROM pull_triage WHERE repo = ? AND number = ?').get(repo.toLowerCase(), number) as TriageRow | undefined;

/** The verdict in force on a pull request (the latest not undone), or null. */
export const currentVerdict = (repo: string, number: number) =>
  (db.prepare('SELECT * FROM pull_verdicts WHERE repo = ? AND number = ? AND undone_at IS NULL ORDER BY created_at DESC, seq DESC LIMIT 1').get(repo.toLowerCase(), number) as VerdictRow | undefined) ?? null;

/** Which pull requests a verdict may be given on: the ones triage had something to say about. */
function eligible(t: TriageRow) {
  const s = JSON.parse(t.signals) as Signals;
  return s.duplicates.length > 0 || s.held.length > 0 || Boolean(s.linkedItemId) || Boolean(t.label);
}

/** Refuse early (before an agent's proposal parks) what can only fail. */
export function checkVerdict(projectId: string, i: { number: number; verdict: Verdict; of?: number | undefined }) {
  const tr = repoOf(projectId);
  const t = triaged(tr.repo, i.number);
  if (!t || t.project_id !== projectId) throw new CoreError(404, 'pull_not_triaged', { number: i.number, hint: 'Only pull requests Upfund triaged (held, a possible duplicate, or linked) take a verdict. See github.pulls.' });
  if (!eligible(t)) throw new CoreError(409, 'pull_not_flagged', { number: i.number, hint: 'Triage found nothing to judge on this pull request.' });
  if (i.verdict === 'duplicate') {
    if (i.of === undefined) throw new CoreError(400, 'of_required', { hint: 'A duplicate of which pull request? Pass of: its number.' });
    if (i.of === i.number) throw new CoreError(400, 'bad_of', { hint: 'A pull request is not a duplicate of itself.' });
    const other = triaged(tr.repo, i.of);
    if (!other || other.project_id !== projectId) throw new CoreError(404, 'pull_not_triaged', { number: i.of, hint: 'The other pull request must be one Upfund triaged in the same repo.' });
  } else if (i.of !== undefined) throw new CoreError(400, 'of_only_for_duplicate');
  return { tr, t };
}

/** Record the maintainer's verdict. `via` says whose click: theirs directly, or their confirm of an agent's proposal. */
export function giveVerdict(projectId: string, i: { number: number; verdict: Verdict; of?: number | undefined }, via: 'maintainer' | 'confirmed_agent_proposal') {
  const { tr, t } = checkVerdict(projectId, i);
  const cur = currentVerdict(tr.repo, i.number);
  if (cur && cur.verdict === i.verdict && (cur.of_number ?? undefined) === i.of) return { unchanged: true, verdict: shapeVerdict(cur) };
  const s = JSON.parse(t.signals) as Signals;
  // What triage saw when the verdict was given: the features a classifier would learn from.
  const seen = {
    held: s.held,
    duplicates: s.duplicates,
    linkedIssue: s.linkedIssue,
    linkedItemId: s.linkedItemId,
    claimsItem: s.claimsItem,
    related: s.related.length,
    changed: s.changed,
    files: s.files.length,
    authorAssociation: t.author_association,
    label: t.label,
  };
  const now = nowIso();
  db.exec('BEGIN');
  try {
    // A new verdict replaces the one in force (recorded as undone by it, so the history stays whole).
    if (cur) db.prepare('UPDATE pull_verdicts SET undone_at = ? WHERE id = ?').run(now, cur.id);
    // fine: Upfund's own label comes off. The label that was on is kept, so undo can put it back.
    const drop = i.verdict === 'fine' ? (t.label && UPFUND_LABELS.includes(t.label) ? t.label : null) : null;
    const id = uid();
    db.prepare(`INSERT INTO pull_verdicts (id, project_id, repo, number, verdict, of_number, via, signals, label_removed, created_at, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${NEXT_SEQ('pull_verdicts')})`).run(
      id,
      projectId,
      tr.repo.toLowerCase(),
      i.number,
      i.verdict,
      i.of ?? null,
      via,
      JSON.stringify(seen),
      drop,
      now,
    );
    if (drop) {
      db.prepare('UPDATE pull_triage SET label = NULL WHERE repo = ? AND number = ?').run(tr.repo.toLowerCase(), i.number);
      if (can('issues', 'write')) enqueue('github.unlabel', `unlabel:${tr.repo.toLowerCase()}#${i.number}:${drop}`, { projectId, number: i.number, label: drop }, { projectId });
    }
    // Replacing a fine that took a label off: the label goes back on (spam keeps it held).
    if (cur?.label_removed && i.verdict !== 'fine') restoreLabel(projectId, tr.repo, i.number, cur.label_removed);
    logDecision({
      projectId,
      featureId: s.linkedItemId,
      subject: 'pull',
      subjectId: `${tr.repo.toLowerCase()}#${i.number}`,
      action: `pr_${i.verdict}`,
      actor: 'maintainer',
      signals: { verdict: i.verdict, ...(i.of !== undefined ? { of: i.of } : {}), via, replaced: cur?.verdict ?? null, triage: seen },
    });
    db.exec('COMMIT');
    return { verdict: shapeVerdict(currentVerdict(tr.repo, i.number)!) };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function restoreLabel(projectId: string, repo: string, number: number, label: string) {
  db.prepare('UPDATE pull_triage SET label = ? WHERE repo = ? AND number = ?').run(label, repo.toLowerCase(), number);
  if (can('issues', 'write')) enqueue('github.label', `label:${repo.toLowerCase()}#${number}:${label}`, { projectId, number, label }, { projectId });
}

/** Undo: the verdict in force is flipped back, and the flip is recorded. */
export function undoVerdict(projectId: string, number: number, via: 'maintainer' | 'confirmed_agent_proposal') {
  const tr = repoOf(projectId);
  const cur = currentVerdict(tr.repo, number);
  if (!cur || cur.project_id !== projectId) throw new CoreError(409, 'no_verdict', { number, hint: 'There is no verdict on that pull request to undo.' });
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE pull_verdicts SET undone_at = ? WHERE id = ?').run(nowIso(), cur.id);
    if (cur.label_removed) restoreLabel(projectId, tr.repo, number, cur.label_removed);
    const s = JSON.parse(cur.signals) as { linkedItemId?: string | null };
    logDecision({
      projectId,
      featureId: s.linkedItemId ?? null,
      subject: 'pull',
      subjectId: `${tr.repo.toLowerCase()}#${number}`,
      action: 'pr_verdict_undone',
      actor: 'maintainer',
      signals: { was: cur.verdict, ...(cur.of_number !== null ? { of: cur.of_number } : {}), via, restoredLabel: cur.label_removed },
    });
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { undone: cur.verdict, number };
}

function shapeVerdict(v: VerdictRow) {
  return { number: v.number, verdict: v.verdict, of: v.of_number, labeller: 'maintainer' as const, via: v.via, at: v.created_at, undoneAt: v.undone_at, labelRemoved: v.label_removed };
}

/** For github.pulls and the admin: the verdict in force on each PR, and who is marked a duplicate of it. */
export function verdictMap(projectId: string) {
  const rows = db.prepare('SELECT * FROM pull_verdicts WHERE project_id = ? AND undone_at IS NULL ORDER BY created_at').all(projectId) as unknown as VerdictRow[];
  const byNumber = new Map<number, ReturnType<typeof shapeVerdict>>();
  const duplicatedBy = new Map<number, number[]>();
  for (const r of rows) byNumber.set(r.number, shapeVerdict(r));
  for (const v of byNumber.values()) if (v.verdict === 'duplicate' && v.of !== null) duplicatedBy.set(v.of, [...(duplicatedBy.get(v.of) ?? []), v.number]);
  return { byNumber, duplicatedBy };
}

/** Triage asks before labelling again: a PR the maintainer called fine keeps its label off. */
export const judgedFine = (repo: string, number: number) => currentVerdict(repo, number)?.verdict === 'fine';

/**
 * The labelled history (pulls.verdicts): every verdict, newest first, undone ones included and
 * marked, with the triage signals at the time. Title and author are the contributor's words.
 */
export function verdictsOf(projectId: string, o: { limit?: number; includeUndone?: boolean } = {}) {
  const rows = db
    .prepare(
      `SELECT v.*, t.title, t.author, t.url FROM pull_verdicts v LEFT JOIN pull_triage t ON t.repo = v.repo AND t.number = v.number
        WHERE v.project_id = ? ${o.includeUndone === false ? 'AND v.undone_at IS NULL' : ''} ORDER BY v.created_at DESC, v.seq DESC LIMIT ?`,
    )
    .all(projectId, Math.min(Math.max(o.limit ?? 100, 1), 500)) as unknown as (VerdictRow & { title: string | null; author: string | null; url: string | null })[];
  return rows.map((r) => ({ ...shapeVerdict(r), repo: r.repo, url: r.url, title: r.title ?? '', author: r.author ?? '', signals: JSON.parse(r.signals) as Record<string, unknown> }));
}

registerRunner('github.unlabel', {
  cost: 1,
  async run(p: { projectId: string; number: number; label: string }, w) {
    const tr = trackerRepo(p.projectId);
    if (!tr || !UPFUND_LABELS.includes(p.label) || !settingsOf(tr).sync) return { skipped: true };
    // Undone meanwhile (the label is Upfund's again): leave it on.
    const t = triaged(tr.repo, p.number);
    if (t?.label === p.label) return { skipped: 'label_back' };
    await removeLabel(tr.repo, p.number, p.label, w);
    return { unlabelled: p.label };
  },
});

