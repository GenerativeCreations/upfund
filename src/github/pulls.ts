/**
 * Pull request triage (architecture §1e; security M9, M10). Upfund reads open pull requests through
 * the API (titles, descriptions, the names of changed files; never the code, never a checkout) and
 * only ever suggests or holds:
 *
 *   check run  one per head commit, named "Upfund / triage", ALWAYS concluding `neutral` (M9: with
 *              Checks: write it could otherwise make a pull request look green). Its words come from
 *              the vetted builder: numbers, fixed phrases and adopted titles only.
 *   label      at most one: `upfund:possible-duplicate`, or `upfund:held` when the project's mode is
 *              `hold`. Nothing is ever closed, merged or blocked.
 *   signals    cheap ones first: the issue it closes (the only way a PR counts as linked to an item:
 *              an `Upfund: <id>` trailer anyone can type is noted, never trusted, M10), other open
 *              PRs closing the same issue or touching the same files, similar titles (the duplicates
 *              module's keyword scoring), related requests on the board, and the spam signals the
 *              architecture lists that need no extra calls.
 */
import { db, uid } from '../db';
import { DUPLICATE_AT, RELATED_AT, similar } from '../duplicates';
import { keywordMatches } from '../duplicates/keyword';
import { checkRunPayload } from '../registry/vetted';
import { enqueue, registerRunner } from '../trackers/outbox';
import { linkOf, settingsOf, trackerRepo, type TrackerRepo } from '../trackers/store';
import { asInstallation, can } from './app';
import { onPullsHook, boardUrl } from './sync';
import { addLabel, repoPath } from './tracker';
import { CoreError } from '../core';
import { onPull } from './claims';
import { liveClaims } from '../claims/store';
import { judgedFine, verdictMap } from './verdicts';
import { DENOUNCED, holdOf, trustFor, trustMany } from '../trust';

db.exec(`
  CREATE TABLE IF NOT EXISTS pull_triage (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    title TEXT NOT NULL,
    author TEXT,
    author_association TEXT,
    url TEXT NOT NULL,
    signals TEXT NOT NULL,
    label TEXT,
    check_run_id TEXT,
    state TEXT NOT NULL DEFAULT 'open',
    updated_at TEXT NOT NULL,
    UNIQUE (repo, number)
  );
`);

export const CHECK_NAME = 'Upfund / triage';

interface GhPull {
  number: number;
  title: string;
  body: string | null;
  state: string;
  draft?: boolean;
  user?: { login?: string; type?: string };
  author_association?: string;
  head?: { sha?: string };
  labels?: ({ name?: string } | string)[];
}

// `(?:\s*:)?\s+`, not `\s*:?\s+`: a pull request's text is anyone's, and that one takes seconds on a long run of spaces.
export const CLOSES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?:\s*:)?\s+#(\d{1,9})\b/gi;
const TRAILER = /^Upfund:\s*([0-9a-f-]{36})\s*$/im;
/** The brief asks an agent to declare itself (§1f): noted, never punished. */
const AGENT = /^Upfund-Agent:[ \t]*([A-Za-z0-9][A-Za-z0-9 ._/-]{0,39})[ \t]*$/im;
const FIRST_TIMER = new Set(['FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE']);

export interface Signals {
  linkedIssue: number | null;
  linkedItemId: string | null;
  /** An `Upfund: <id>` trailer: noted for the maintainer, never counted as a link (M10). */
  claimsItem: string | null;
  duplicates: { number: number; why: string }[];
  related: { itemId: string; number: number | null }[];
  /** Why it would be held, if triage holds it (after the author's trust). */
  held: string[];
  /** Every drive-by signal that fired, before trust (so a later trust change re-reads it). */
  reasons?: string[];
  /** The agent named in an `Upfund-Agent:` trailer, if it was declared. */
  agent?: string | null;
  changed: number;
  files: string[];
}

async function filesOf(repo: string, n: number) {
  const r = await asInstallation<{ filename?: string; additions?: number; deletions?: number; sha?: string }[]>(`${repoPath(repo)}/pulls/${n}/files?per_page=100`);
  return (Array.isArray(r.json) ? r.json : [])
    .filter((f) => f.filename)
    .slice(0, 300)
    .map((f) => ({ filename: String(f.filename), additions: Number(f.additions) || 0, deletions: Number(f.deletions) || 0, sha: f.sha ? String(f.sha) : undefined }));
}

/** The most recently updated open pull requests a pass triages (each new commit costs a files call). */
const TRIAGE_NEWEST = 50;
const PAGE = 100;
/** Past this many pages the list is cut short, and nothing is marked closed for being missing from it. */
const MAX_PAGES = 30;

/** Triage the repo's open pull requests (a sync pass, or a pull_request webhook). */
export async function triagePulls(tr: TrackerRepo, o: { now?: Date } = {}) {
  const s = settingsOf(tr);
  if (s.pulls === 'off' || !can('pull_requests', 'read')) return { skipped: s.pulls === 'off' ? 'off' : 'needs_pull_requests_permission' };
  const listed: GhPull[] = [];
  let complete = false;
  for (let page = 1; page <= MAX_PAGES && !complete; page++) {
    const r = await asInstallation<GhPull[]>(`${repoPath(tr.repo)}/pulls?state=open&sort=updated&direction=desc&per_page=${PAGE}&page=${page}`);
    const rows = Array.isArray(r.json) ? r.json : [];
    listed.push(...rows);
    complete = rows.length < PAGE;
  }
  const pulls = listed.slice(0, TRIAGE_NEWEST).filter((p) => Number.isInteger(p.number) && typeof p.head?.sha === 'string' && /^[0-9a-f]{7,64}$/.test(p.head.sha));
  const [owner, name] = tr.repo.split('/');
  // Everything seen, with its files (fetched once per head commit).
  const seen = new Map<number, { pull: GhPull; files: string[]; diff: Awaited<ReturnType<typeof filesOf>> | null }>();
  for (const p of pulls) {
    const known = db.prepare('SELECT head_sha, signals FROM pull_triage WHERE repo = ? AND number = ?').get(tr.repo.toLowerCase(), p.number) as { head_sha: string; signals: string } | undefined;
    const fresh = !known || known.head_sha !== p.head!.sha;
    const diff = fresh ? await filesOf(tr.repo, p.number) : null;
    seen.set(p.number, { pull: p, files: diff ? diff.map((f) => f.filename) : (JSON.parse(known!.signals) as Signals).files, diff });
  }
  const linkedOf = (p: GhPull) => {
    const m = [...String(p.body ?? '').matchAll(CLOSES)].map((x) => Number(x[1]));
    return m.length ? m[0] : null;
  };
  let triaged = 0;
  for (const { pull: p, files, diff } of seen.values()) {
    const linkedIssue = linkedOf(p);
    const link = linkedIssue ? linkOf('github', tr.repo, linkedIssue) : undefined;
    // Before the check run: a draft that claims the item, or work that renews its author's claim.
    await onPull(tr, { number: p.number, draft: Boolean(p.draft), login: String(p.user?.login ?? ''), bot: p.user?.type === 'Bot', itemId: link?.labelled ? link.feature_id : null, files: diff }, o.now);
    if (!diff) continue;
    const others = [...seen.values()].filter((o) => o.pull.number !== p.number);
    const duplicates: Signals['duplicates'] = [];
    const docs = others.map((o) => ({ id: String(o.pull.number), title: String(o.pull.title ?? ''), body: o.pull.body ?? '' }));
    const similarTitles = new Map(keywordMatches({ title: String(p.title ?? ''), body: p.body ?? '' }, docs).map((m) => [Number(m.id), m.score]));
    for (const o of others) {
      const why: string[] = [];
      if (linkedIssue && linkedOf(o.pull) === linkedIssue) why.push('closes the same issue');
      const shared = files.filter((f) => o.files.includes(f)).length;
      if (shared >= 2 || (shared >= 1 && Math.min(files.length, o.files.length) === 1)) why.push(`${shared} shared file${shared === 1 ? '' : 's'}`);
      if ((similarTitles.get(o.pull.number) ?? 0) >= DUPLICATE_AT) why.push('a similar title');
      if (why.length) duplicates.push({ number: o.pull.number, why: why.join(', ') });
    }
    const related = link?.feature_id ? [] : similar(tr.project_id, { title: String(p.title ?? ''), body: p.body ?? '' }, { min: RELATED_AT, limit: 3 }).map((m) => ({ itemId: m.itemId, number: m.number }));
    // Summed from the files: GitHub's list of pull requests carries no size.
    const changed = diff.reduce((n, f) => n + f.additions + f.deletions, 0);
    const body = String(p.body ?? '').trim();
    const described = body.replace(TRAILER, '').replace(AGENT, '').replace(CLOSES, '').trim();
    const held: string[] = [];
    if (FIRST_TIMER.has(String(p.author_association ?? ''))) held.push('first-time contributor');
    if (!linkedIssue) held.push('no linked issue');
    if (described.length < 30) held.push('almost no description');
    else if (changed > 500 && described.length < 200) held.push('a short description for a large change');
    // Held when it looks like a drive-by: unlinked, from someone new, and barely described. The
    // author's trust (triage only): ring 0/1 aren't "first-time"; denounced in your own list is held.
    const hold = holdOf(held, trustFor(tr.project_id, p.user?.login));
    const signals: Signals = { linkedIssue, linkedItemId: link?.feature_id ?? null, claimsItem: TRAILER.exec(body)?.[1] ?? null, duplicates, related, held: hold, reasons: held, agent: AGENT.exec(body)?.[1].trim() ?? null, changed, files };
    const labels = (p.labels ?? []).map((l) => (typeof l === 'string' ? l : String(l?.name ?? '')));
    // The maintainer called it fine: Upfund's label stays off, even on a new commit.
    const label = judgedFine(tr.repo, p.number) ? null : duplicates.length ? 'upfund:possible-duplicate' : hold.length && s.pulls === 'hold' ? 'upfund:held' : null;
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO pull_triage (id, project_id, repo, number, head_sha, title, author, author_association, url, signals, label, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo, number) DO UPDATE SET head_sha = excluded.head_sha, title = excluded.title, signals = excluded.signals, label = COALESCE(excluded.label, pull_triage.label), state = 'open', updated_at = excluded.updated_at`,
    ).run(uid(), tr.project_id, tr.repo.toLowerCase(), p.number, p.head!.sha!, String(p.title ?? '').slice(0, 300), String(p.user?.login ?? ''), String(p.author_association ?? ''), `https://github.com/${owner}/${name}/pull/${p.number}`, JSON.stringify(signals), label, now);
    if (can('checks', 'write')) enqueue('github.checkRun', `check:${tr.repo.toLowerCase()}#${p.number}@${p.head!.sha}`, { projectId: tr.project_id, number: p.number, sha: p.head!.sha }, { projectId: tr.project_id });
    if (label && !labels.includes(label) && can('issues', 'write')) enqueue('github.label', `label:${tr.repo.toLowerCase()}#${p.number}:${label}`, { projectId: tr.project_id, number: p.number, label }, { projectId: tr.project_id });
    triaged++;
  }
  // Closed or merged since: no longer open. Reopened with no new commit: open again.
  const open = new Set(listed.map((p) => p.number));
  const known = db.prepare('SELECT id, repo, number, state FROM pull_triage WHERE project_id = ?').all(tr.project_id) as { id: string; repo: string; number: number; state: string }[];
  for (const k of known) {
    const here = k.repo === tr.repo.toLowerCase(); // else from a repo this project was linked to before
    const state = here && open.has(Number(k.number)) ? 'open' : complete || !here ? 'closed' : k.state;
    if (state !== k.state) db.prepare('UPDATE pull_triage SET state = ? WHERE id = ?').run(state, k.id);
  }
  return { triaged, open: open.size };
}

onPullsHook((tr, o) => triagePulls(tr, o).catch((e) => (e instanceof CoreError ? { error: e.code } : Promise.reject(e))));

const triageOn = (tr: TrackerRepo) => settingsOf(tr).sync && settingsOf(tr).pulls !== 'off';

registerRunner('github.checkRun', {
  cost: 1,
  async run(p: { projectId: string; number: number; sha: string }, w) {
    const tr = trackerRepo(p.projectId);
    const row = tr && (db.prepare('SELECT head_sha, author, signals, check_run_id FROM pull_triage WHERE repo = ? AND number = ?').get(tr.repo.toLowerCase(), p.number) as { head_sha: string; author: string; signals: string; check_run_id: string | null } | undefined);
    if (!tr || !row || row.head_sha !== p.sha) return { skipped: 'moved_on' };
    if (!triageOn(tr)) return { skipped: 'turned_off' };
    if (!/^[0-9a-f]{7,64}$/.test(p.sha)) throw new CoreError(400, 'bad_sha');
    const sig = JSON.parse(row.signals) as Signals;
    // A check run is public: a denouncement is the maintainer's business, never said on GitHub.
    const said = sig.held.filter((h) => h !== DENOUNCED);
    const live = sig.linkedItemId ? liveClaims(sig.linkedItemId) : [];
    // On a private repo too: the check run is on that repo, where the claim was made.
    const claimedBy = live.length && !live.some((c) => c.login.toLowerCase() === row.author.toLowerCase()) ? live[0].login : null;
    const text = checkRunPayload({ linkedItemId: sig.linkedItemId, linkedIssue: sig.linkedIssue, duplicates: sig.duplicates, related: sig.related, held: sig.held.length && !said.length ? ['for the maintainer’s review'] : said, claimedBy, agent: Boolean(sig.agent), boardUrl: boardUrl() });
    w.spend();
    // Always `neutral` (M9): the check reports; it never passes, fails or blocks.
    const r = await asInstallation<{ id: number }>(`${repoPath(tr.repo)}/check-runs`, {
      method: 'POST',
      body: { name: CHECK_NAME, head_sha: p.sha, status: 'completed', conclusion: 'neutral', completed_at: new Date().toISOString(), output: { title: text.title, summary: text.body } },
    });
    db.prepare('UPDATE pull_triage SET check_run_id = ? WHERE repo = ? AND number = ?').run(String(r.json?.id ?? ''), tr.repo.toLowerCase(), p.number);
    return { checkRun: r.json?.id ?? null };
  },
});

registerRunner('github.label', {
  cost: 1,
  async run(p: { projectId: string; number: number; label: string }, w) {
    const tr = trackerRepo(p.projectId);
    if (!tr || !['upfund:possible-duplicate', 'upfund:held'].includes(p.label)) return { skipped: true };
    if (!triageOn(tr)) return { skipped: 'turned_off' };
    if (judgedFine(tr.repo, p.number)) return { skipped: 'judged_fine' };
    await addLabel(tr.repo, p.number, p.label, w);
    return { labelled: p.label };
  },
});

/**
 * What triage found, for the admin and the agent. PR titles are a stranger's words. Trusted authors
 * come first (their ring's weight, then the newest), and the hold is re-read with their trust now.
 */
export function pullsOf(projectId: string) {
  const { byNumber, duplicatedBy } = verdictMap(projectId);
  const rows = db.prepare("SELECT number, url, title, author, author_association, head_sha, signals, label, check_run_id, state, updated_at FROM pull_triage WHERE project_id = ? AND state = 'open' ORDER BY number DESC LIMIT 100").all(projectId) as Record<string, unknown>[];
  const trust = trustMany(projectId, rows.map((r) => String(r.author ?? '')));
  return rows
    .map(({ signals, ...r }) => {
      const s = JSON.parse(String(signals)) as Signals;
      const { files: _f, reasons, ...rest } = s;
      const n = Number(r.number);
      const who = trust.get(String(r.author ?? '').toLowerCase()) ?? null;
      const held = reasons ? holdOf(reasons, who) : s.held;
      // Worth a verdict: triage had something to say (held, a possible duplicate, or linked).
      const flagged = s.duplicates.length > 0 || held.length > 0 || Boolean(s.linkedItemId) || Boolean(r.label);
      return { ...r, number: n, ...rest, held, files: s.files.length, flagged, verdict: byNumber.get(n) ?? null, duplicatedBy: duplicatedBy.get(n) ?? [], trust: who ? { ring: who.ring, weight: who.weight, badge: who.badge, why: who.why, path: who.path, denounced: who.denounced, warnings: who.warnings } : null };
    })
    .sort((a, b) => (b.trust?.weight ?? 0) - (a.trust?.weight ?? 0) || Number(b.number) - Number(a.number));
}
