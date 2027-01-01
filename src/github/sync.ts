/**
 * Issue sync (architecture §1a–1b, DX doc §4): a project's repo, through the maintainer's own App.
 *
 *   in   Issues labelled `upfund` become community requests. Their words are a stranger's (B5): they
 *        are cleaned and held exactly like a request typed on the board, returned to agents as
 *        untrusted data, and never reach a GitHub-bound surface unadopted (H2). An issue in a
 *        private repo waits for the maintainer's confirm before its first publication (L8).
 *        Removing the label unpublishes: the request leaves the board (a priced one keeps its terms).
 *   out  Everything Upfund writes goes through the outbox (paced, idempotent) and carries only text
 *        from the vetted builders.
 *   how  Webhooks when GitHub can reach this server; otherwise (a local server, no tunnel) a poll on
 *        a timer, and "Sync now". Upfund's own writes come back as events and are ignored by the
 *        sender's App identity (L3).
 */
import { CoreError } from '../core';
import { LIMITS } from '../config';
import { db, uid } from '../db';
import { relyingParty } from '../approvals/passkey';
import { ensureNumbers, linkedItems } from '../render/data';
import { cleanText } from '../votes/text';
import { logDecision } from '../votes/moderation';
import { statusCommentPayload, roadmapIssuePayload, roadmapMarker, trackerIssuePayload } from '../registry/vetted';
import { drain, enqueue, firstQueuedAt, registerRunner, retryFailed } from '../trackers/outbox';
import { logOp } from '../registry/store';
import type { ExternalIssue } from '../trackers/plug';
import {
  DEFAULT_SYNC,
  linkById,
  linkOf,
  linkOfFeature,
  repoByName,
  settingsOf,
  trackerRepo,
  trackerRepos,
  type SyncSettings,
  type TrackerLink,
  type TrackerRepo,
} from '../trackers/store';
import { asInstallation, can, installedOn, refreshPermissions } from './app';
import { parseGitHub } from './names';
import { github, repoPath, senderIsUs, toExternal, upsertRoadmapIssue, type GhIssue } from './tracker';
import { recheckProjects } from './visibility';
import { mirrorIssueLabels } from './labels';

export const boardUrl = () => relyingParty().origin;
const nowIso = (now = new Date()) => now.toISOString();

// ─── Which repo a project syncs with ───────────────────────────────────────────────────────────

interface ProjectRow {
  id: string;
  slug: string;
  repo_url: string | null;
  archived_at: string | null;
}
const projectRow = (id: string) => db.prepare('SELECT id, slug, repo_url, archived_at FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;

/**
 * The project's repo, if the installation covers it: asked of GitHub as the installation (so a
 * repo the maintainer didn't pick is refused), and recorded with whether it is private.
 */
export async function linkRepo(projectId: string) {
  const p = projectRow(projectId);
  if (!p) throw new CoreError(404, 'project_not_found');
  const ref = p.repo_url ? parseGitHub(p.repo_url) : null;
  if (!ref?.repo) throw new CoreError(409, 'no_github_repo', { hint: "Set the project's repository to a github.com repo first (Settings → Project)." });
  const inst = installedOn();
  if (!inst) throw new CoreError(409, 'github_not_connected', { hint: 'Connect GitHub in Settings first.' });
  const r = inst.account.toLowerCase() === ref.owner.toLowerCase() ? await asInstallation<{ private?: boolean; name?: string; owner?: { login?: string } }>(`/repos/${ref.owner}/${ref.repo}`) : null;
  if (!r || r.status !== 200) throw new CoreError(409, 'repo_not_installed', { repo: `${ref.owner}/${ref.repo}`, hint: `The GitHub App isn't installed on ${ref.owner}/${ref.repo}. Add the repo to the installation on GitHub.` });
  const repo = `${ref.owner}/${ref.repo}`;
  const existing = trackerRepo(projectId);
  if (existing && existing.repo.toLowerCase() !== repo.toLowerCase()) {
    // A different repo: start over (links to the old repo's issues stay, but nothing more syncs).
    db.prepare('UPDATE tracker_repos SET repo = ?, private = ?, cursor = NULL, pulls_cursor = NULL, roadmap_issue = NULL, roadmap_hash = NULL WHERE project_id = ?').run(repo, r.json?.private ? 1 : 0, projectId);
  } else if (existing) db.prepare('UPDATE tracker_repos SET private = ? WHERE project_id = ?').run(r.json?.private ? 1 : 0, projectId);
  else db.prepare('INSERT INTO tracker_repos (project_id, tracker, repo, private, settings, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(projectId, 'github', repo, r.json?.private ? 1 : 0, JSON.stringify(DEFAULT_SYNC), nowIso());
  return trackerRepo(projectId)!;
}

/** Change how a project syncs (github.configure, a confirm: it writes on GitHub in public). */
export async function configure(projectId: string, patch: Partial<SyncSettings>) {
  const tr = await linkRepo(projectId);
  const next: SyncSettings = { ...settingsOf(tr), ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
  if (!/^[A-Za-z0-9:._ -]{1,50}$/.test(next.label) || next.label.startsWith('upfund:')) throw new CoreError(400, 'bad_label', { hint: 'A GitHub label name, up to 50 characters (upfund:… names are Upfund’s own).' });
  if (next.label !== settingsOf(tr).label) db.prepare('UPDATE tracker_repos SET cursor = NULL WHERE project_id = ?').run(projectId);
  db.prepare('UPDATE tracker_repos SET settings = ? WHERE project_id = ?').run(JSON.stringify(next), projectId);
  // Retries turned off while one is scheduled: stop it and show the failure as it is.
  if (!next.autoRetry && Number(db.prepare("UPDATE tracker_repos SET retry_state = 'failed', retry_at = NULL WHERE project_id = ? AND retry_state = 'retrying'").run(projectId).changes))
    logRetry(projectId, 'not_retried', trackerRepo(projectId)?.retry_error ?? null);
  const first = next.sync ? await syncProject(projectId) : null;
  if (next.sync) await drain().catch(() => null);
  return { settings: next, repo: tr.repo, private: Boolean(tr.private), sync: first, state: syncState(projectId) };
}

// ─── Issues → requests ─────────────────────────────────────────────────────────────────────────

/** A stranger's issue text, cleaned like a request typed on the board (votes/text.ts). */
function cleaned(x: ExternalIssue) {
  const t = cleanText(x.title, { max: LIMITS.title });
  const b = cleanText(x.body ?? '', { max: LIMITS.body, multiline: true });
  const cut = (s: string, max: number) => (s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s);
  return { title: cut(t.text, LIMITS.title) || `Issue #${x.number}`, body: cut(b.text, LIMITS.body) || null, suspect: [...new Set([...t.suspect, ...b.suspect])] };
}

function importIssue(tr: TrackerRepo, x: ExternalIssue) {
  const p = projectRow(tr.project_id);
  if (!p || p.archived_at) return 'project_archived';
  const c = cleaned(x);
  const held: string[] = [];
  // Instruction-like text is held quietly, as on the board; a private repo's issue waits for the
  // maintainer's confirm before its first publication (L8).
  if (c.suspect.includes('injection')) held.push('suspect_injection');
  if (tr.private) held.push('private_repo');
  const id = uid();
  const now = nowIso();
  db.exec('BEGIN');
  try {
    db.prepare("INSERT INTO features (id, project_id, title, body, suspect, held_reasons, github_repo, github_issue, source, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'visitor', 'staged')").run(
      id,
      tr.project_id,
      c.title,
      c.body,
      c.suspect.length ? JSON.stringify(c.suspect) : null,
      held.length ? held.join(',') : null,
      x.repo,
      x.number,
    );
    db.prepare(
      `INSERT INTO tracker_links (id, tracker, repo, number, external_id, project_id, feature_id, direction, state, state_reason, labelled, author, author_association, url, plus_ones, updated_at, created_at)
       VALUES (?, 'github', ?, ?, ?, ?, ?, 'imported', ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
    ).run(uid(), x.repo.toLowerCase(), x.number, x.externalId, tr.project_id, id, x.state, x.stateReason, x.author.login, x.author.association, x.url, x.plusOnes, now, now);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    // Two passes importing the same issue at once: the second finds the first's link.
    if (linkOf('github', x.repo, x.number)) return 'already_linked';
    throw e;
  }
  ensureNumbers(tr.project_id);
  return held.length ? 'imported_held' : 'imported';
}

/** Link an issue Upfund itself opened for an item (found by its marker, e.g. after a lost answer). */
function linkPublished(tr: TrackerRepo, x: ExternalIssue) {
  if (!x.marker || linkOf('github', x.repo, x.number)) return;
  const f = db.prepare('SELECT id FROM features WHERE id = ? AND project_id = ?').get(x.marker, tr.project_id);
  if (!f) return;
  const now = nowIso();
  db.prepare(
    `INSERT INTO tracker_links (id, tracker, repo, number, external_id, project_id, feature_id, direction, state, labelled, url, updated_at, created_at)
     VALUES (?, 'github', ?, ?, ?, ?, ?, 'published', ?, ?, ?, ?, ?) ON CONFLICT (tracker, repo, number) DO NOTHING`,
  ).run(uid(), x.repo.toLowerCase(), x.number, x.externalId, tr.project_id, x.marker, x.state, x.labels.includes(settingsOf(tr).label) ? 1 : 0, x.url, now, now);
  db.prepare('UPDATE features SET github_repo = ?, github_issue = ? WHERE id = ?').run(x.repo, x.number, x.marker);
}

/** The label came off on GitHub: the request leaves the board (unless money is involved). */
function unpublish(link: TrackerLink) {
  const now = nowIso();
  if (link.direction === 'imported' && link.feature_id) {
    const f = db.prepare('SELECT status, hidden FROM features WHERE id = ?').get(link.feature_id) as { status: string; hidden: number } | undefined;
    // A priced request keeps its funders' terms: it stays; only the sync stops.
    if (f && !f.hidden && ['staged', 'roadmap'].includes(f.status)) {
      db.prepare("UPDATE features SET hidden = 1, hidden_by = 'maintainer' WHERE id = ? AND hidden = 0").run(link.feature_id);
      db.prepare('UPDATE tracker_links SET hidden_by_sync = 1 WHERE id = ?').run(link.id);
      logDecision({ projectId: link.project_id, featureId: link.feature_id, subject: 'request', subjectId: link.feature_id, action: 'hide', actor: 'auto', signals: { reason: 'unlabelled_on_github', issue: link.number } });
    }
  }
  db.prepare('UPDATE tracker_links SET labelled = 0, unpublished_at = ? WHERE id = ?').run(now, link.id);
  return 'unpublished';
}
/** Labelled again: what the unlabel hid comes back. */
function republish(link: TrackerLink) {
  if (link.hidden_by_sync && link.feature_id) {
    db.prepare('UPDATE features SET hidden = 0, hidden_by = NULL WHERE id = ? AND hidden = 1').run(link.feature_id);
    logDecision({ projectId: link.project_id, featureId: link.feature_id, subject: 'request', subjectId: link.feature_id, action: 'unhide', actor: 'auto', signals: { reason: 'labelled_on_github', issue: link.number } });
  }
  db.prepare('UPDATE tracker_links SET labelled = 1, unpublished_at = NULL, hidden_by_sync = 0 WHERE id = ?').run(link.id);
  return 'republished';
}

/** An imported request's words changed on GitHub: take the new words, unless the maintainer adopted it. */
function refreshText(link: TrackerLink, x: ExternalIssue) {
  if (link.direction !== 'imported' || !link.feature_id) return;
  const f = db.prepare('SELECT title, body, source, reviewed_at, accepted_at, held_reasons, suspect FROM features WHERE id = ?').get(link.feature_id) as
    | { title: string; body: string | null; source: string; reviewed_at: string | null; accepted_at: string | null; held_reasons: string | null; suspect: string | null }
    | undefined;
  if (!f || f.source !== 'visitor' || f.reviewed_at || f.accepted_at) return;
  const c = cleaned(x);
  if (c.title === f.title && c.body === f.body) return;
  const held = new Set((f.held_reasons ?? '').split(',').filter(Boolean));
  if (c.suspect.includes('injection')) held.add('suspect_injection'); // a hold is never lifted by an edit
  const suspect = new Set([...(f.suspect ? (JSON.parse(f.suspect) as string[]) : []), ...c.suspect]);
  db.prepare('UPDATE features SET title = ?, body = ?, suspect = ?, held_reasons = ? WHERE id = ?').run(c.title, c.body, suspect.size ? JSON.stringify([...suspect]) : null, held.size ? [...held].join(',') : null, link.feature_id);
}

export interface Applied {
  result: string;
  proposal?: string | null;
}

/**
 * One issue as GitHub describes it now, from a webhook or a poll. Idempotent: applying the same
 * state twice changes nothing the second time.
 */
export async function applyIssue(tr: TrackerRepo, x: ExternalIssue, ctx: { via: 'webhook' | 'poll'; sender?: string | null } = { via: 'poll' }): Promise<Applied> {
  const s = settingsOf(tr);
  if (!s.sync) return { result: 'sync_off' };
  if (x.ours) linkPublished(tr, x);
  const link = linkOf('github', x.repo, x.number);
  const labelled = x.labels.includes(s.label);
  if (!link) {
    if (x.ours || !labelled || x.state === 'closed') return { result: 'ignored' };
    const result = importIssue(tr, x);
    const made = linkOf('github', x.repo, x.number);
    if (made?.feature_id) mirrorIssueLabels(tr, made.feature_id, x.labels);
    return { result };
  }
  db.prepare('UPDATE tracker_links SET state = ?, state_reason = ?, plus_ones = ?, author = COALESCE(author, ?), author_association = COALESCE(author_association, ?), updated_at = ? WHERE id = ?').run(
    x.state,
    x.stateReason,
    x.plusOnes,
    x.author.login,
    x.author.association,
    nowIso(),
    link.id,
  );
  let result = 'updated';
  refreshText(link, x);
  // The issue's own labels (not the sync label, not Upfund's) onto the item's labels.
  if (link.feature_id) mirrorIssueLabels(tr, link.feature_id, x.labels);
  if (link.labelled && !labelled) result = unpublish(link);
  else if (!link.labelled && labelled) result = republish(link);
  let proposal: string | null = null;
  if (link.state !== 'closed' && x.state === 'closed') {
    proposal = await onClosed(tr, linkById(link.id)!, x, ctx);
    result = 'closed';
  } else if (link.state === 'closed' && x.state === 'open') {
    reopened(link);
    result = 'reopened';
  }
  if (link.feature_id) queueStatus(link.feature_id);
  return { result, proposal };
}

// Filled in by the proposals module (closed → proposals); a no-op until it is loaded.
let closedHandler: (tr: TrackerRepo, link: TrackerLink, x: ExternalIssue, ctx: { via: string; sender?: string | null }) => Promise<string | null> = async () => null;
let reopenedHandler: (link: TrackerLink) => void = () => {};
export const onClosedHook = (fn: typeof closedHandler, re: typeof reopenedHandler) => {
  closedHandler = fn;
  reopenedHandler = re;
};
const onClosed = (tr: TrackerRepo, link: TrackerLink, x: ExternalIssue, ctx: { via: string; sender?: string | null }) => closedHandler(tr, link, x, ctx);
const reopened = (link: TrackerLink) => reopenedHandler(link);

/** PR triage answers a GitHub refusal as { error } (so a poll still finishes): a failure all the same. */
const pullsFailed = (r: unknown) => {
  const code = r && typeof r === 'object' && typeof (r as { error?: unknown }).error === 'string' ? (r as { error: string }).error : null;
  if (code) throw new CoreError(502, code);
};

// Filled in by the pull-request triage module.
let pullsHandler: (tr: TrackerRepo, o: { now: Date }) => Promise<unknown> = async () => null;
export const onPullsHook = (fn: typeof pullsHandler) => void (pullsHandler = fn);

// Filled in by the claims module (claims.ts): `/upfund claim` comments, and the leases.
interface ClaimsHook {
  comment(tr: TrackerRepo, number: number, c: any, now: Date): Promise<string>;
  poll(tr: TrackerRepo, now: Date): Promise<void>;
  settle(tr: TrackerRepo, now: Date): Promise<void>;
}
let claims: ClaimsHook = { comment: async () => 'ignored', poll: async () => {}, settle: async () => {} };
export const onClaimsHook = (h: ClaimsHook) => void (claims = h);

// ─── Polling ───────────────────────────────────────────────────────────────────────────────────

export async function syncProject(projectId: string, o: { now?: Date; retry?: boolean } = {}) {
  const tr = trackerRepo(projectId);
  if (!tr) return { skipped: 'not_linked' };
  const s = settingsOf(tr);
  if (!s.sync) return { skipped: 'sync_off' };
  const now = o.now ?? new Date();
  const counts: Record<string, number> = {};
  if (!can('issues', 'read')) {
    db.prepare('UPDATE tracker_repos SET last_error = ? WHERE project_id = ?').run('needs_issues_permission', projectId);
    return { skipped: 'needs_issues_permission' };
  }
  let cursor = tr.cursor;
  try {
    for await (const x of github.list(tr.repo, { label: s.label, since: tr.cursor })) {
      const r = await applyIssue(tr, x, { via: 'poll' });
      counts[r.result] = (counts[r.result] ?? 0) + 1;
      if (!cursor || x.updatedAt > cursor) cursor = x.updatedAt;
    }
    await claims.poll(tr, now);
    pullsFailed(await pullsHandler(trackerRepo(projectId)!, { now }));
    await claims.settle(tr, now);
    db.prepare('UPDATE tracker_repos SET cursor = ?, last_synced_at = ?, last_error = NULL WHERE project_id = ?').run(cursor ?? now.toISOString(), now.toISOString(), projectId);
  } catch (e) {
    const code = e instanceof CoreError ? e.code : 'error';
    db.prepare('UPDATE tracker_repos SET last_error = ?, last_synced_at = ? WHERE project_id = ?').run(code, now.toISOString(), projectId);
    // Whatever the pass was (a retry, the safety net, Sync now), the next step of the backoff follows.
    noteFailure(projectId, code, { now, advance: true });
    if (!(e instanceof CoreError)) throw e;
    return { error: e.code, counts };
  }
  noteSuccess(projectId, now);
  publishProject(projectId);
  return { counts };
}

let lastRefresh = 0;
/** The permissions and the repo links' visibility, at most every ten minutes (or now, for Sync now). */
async function refreshMaybe(force?: boolean) {
  if (!force && Date.now() - lastRefresh <= 10 * 60_000) return;
  lastRefresh = Date.now();
  await refreshPermissions().catch(() => null);
  await recheckProjects().catch(() => []);
}
/** One project's pass; a crash in one never stops the others (it is recorded and retried). */
async function syncOne(projectId: string, o: { now?: Date; retry?: boolean }) {
  try {
    return await syncProject(projectId, o);
  } catch {
    return { error: 'error' };
  }
}

/**
 * Every synced project, then the outbox. What the timer runs, and "Sync now". Refreshes the
 * permissions and the repo links' visibility at most every ten minutes (only when connected).
 */
export async function syncAll(o: { now?: Date; force?: boolean } = {}) {
  if (!installedOn()) return { projects: [], outbox: null };
  await refreshMaybe(o.force);
  const projects = [];
  for (const tr of trackerRepos()) if (settingsOf(tr).sync) projects.push({ projectId: tr.project_id, ...(await syncOne(tr.project_id, o)) });
  if (o.force) retryFailed('github', o.now);
  const outbox = await drain({ now: o.now ? () => o.now! : undefined });
  return { projects, outbox };
}

// ─── Retries and the safety net ────────────────────────────────────────────────────────────────

/** Minutes before each targeted re-sync of a repo whose delivery or sync failed; then it stops. */
export const RETRY_MINUTES = [1, 5, 15] as const;
/** How often a repo is read anyway while webhooks work (Settings → GitHub). */
export const SAFETY_NET_MINUTES: Record<SyncSettings['safetyNet'], number | null> = { off: null, '15m': 15, '1h': 60 };
/** With no webhooks (a local server, no tunnel), polling is the only way in. */
export const POLL_MINUTES = 5;

const RETRY_OP = 'github.retry';
const logRetry = (projectId: string, outcome: string, error: string | null) => logOp({ op: RETRY_OP, actor: 'auto', client: 'timer', outcome, projectId, error });

/**
 * A delivery or sync for this project's repo failed. The first failure schedules a re-sync in a
 * minute; a failed re-sync (`advance`) moves to the next step, 5 then 15 minutes, and after the
 * last one it stops ("failed: Sync now"). More failures while one is scheduled only count: they
 * never schedule another, so a burst of failed deliveries is one re-sync, not a storm.
 * The activity timeline gets one line per change of state (failing, recovered, stopped), never one
 * per failure.
 */
export function noteFailure(projectId: string, code: string, o: { now?: Date; advance?: boolean } = {}) {
  const tr = trackerRepo(projectId);
  if (!tr) return null;
  const now = o.now ?? new Date();
  const s = settingsOf(tr);
  const failures = tr.retry_failures + 1;
  const since = tr.retry_since ?? nowIso(now);
  if (tr.retry_state === 'retrying' && !o.advance) {
    db.prepare('UPDATE tracker_repos SET retry_failures = ?, retry_error = ? WHERE project_id = ?').run(failures, code, projectId);
    return 'retrying';
  }
  if (tr.retry_state === 'failed' && !o.advance) {
    db.prepare('UPDATE tracker_repos SET retry_failures = ?, retry_error = ? WHERE project_id = ?').run(failures, code, projectId);
    return 'failed';
  }
  const step = tr.retry_state === null ? 0 : tr.retry_attempts;
  if (s.autoRetry && step < RETRY_MINUTES.length) {
    const at = nowIso(new Date(now.getTime() + RETRY_MINUTES[step] * 60_000));
    db.prepare("UPDATE tracker_repos SET retry_state = 'retrying', retry_at = ?, retry_attempts = ?, retry_failures = ?, retry_error = ?, retry_since = ? WHERE project_id = ?").run(at, step + 1, failures, code, since, projectId);
    if (tr.retry_state === null) logRetry(projectId, 'retrying', code);
    return 'retrying';
  }
  db.prepare("UPDATE tracker_repos SET retry_state = 'failed', retry_at = NULL, retry_failures = ?, retry_error = ?, retry_since = ? WHERE project_id = ?").run(failures, code, since, projectId);
  if (tr.retry_state !== 'failed') logRetry(projectId, s.autoRetry ? 'gave_up' : 'not_retried', code);
  return 'failed';
}

/** A full pass over the repo worked: the backoff starts over, and a recovery is recorded once. */
export function noteSuccess(projectId: string, _now = new Date()) {
  const tr = trackerRepo(projectId);
  if (!tr || (tr.retry_state === null && !tr.retry_failures)) return;
  db.prepare('UPDATE tracker_repos SET retry_state = NULL, retry_at = NULL, retry_attempts = 0, retry_failures = 0, retry_error = NULL, retry_since = NULL WHERE project_id = ?').run(projectId);
  if (tr.retry_state !== null) logRetry(projectId, 'recovered', null);
}

/**
 * What the 20-second timer runs: each synced repo whose re-sync is due, or whose safety-net pass
 * is due (every 5 minutes with no webhooks; with webhooks, as the project chose: 15 minutes by
 * default, hourly, or never), then the outbox.
 */
export async function syncDue(o: { now?: Date; webhooks: boolean }) {
  if (!installedOn()) return null;
  const now = o.now ?? new Date();
  const due: { projectId: string; retry: boolean }[] = [];
  for (const tr of trackerRepos()) {
    const s = settingsOf(tr);
    if (!s.sync) continue;
    const retry = tr.retry_state === 'retrying' && tr.retry_at !== null && tr.retry_at <= nowIso(now);
    const every = o.webhooks ? SAFETY_NET_MINUTES[s.safetyNet] : POLL_MINUTES;
    // While a re-sync is scheduled it is the next pass; the safety net waits (no double reads, no skipped step).
    const poll = tr.retry_state !== 'retrying' && every !== null && (!tr.last_synced_at || now.getTime() - Date.parse(tr.last_synced_at) >= every * 60_000);
    if (retry || poll) due.push({ projectId: tr.project_id, retry });
  }
  if (due.length) await refreshMaybe();
  const projects = [];
  for (const d of due) projects.push({ ...d, ...(await syncOne(d.projectId, { now, retry: d.retry })) });
  const outbox = await drain({ now: o.now ? () => o.now! : undefined });
  return { projects, outbox };
}

/** Plain words for a failed sync, for Settings and for agents. */
export function failureWords(code: string | null) {
  const words: Record<string, string> = {
    github_unreachable: 'GitHub did not answer in time.',
    github_error: 'GitHub answered with an error.',
    github_bad_answer: 'GitHub sent an answer Upfund could not read.',
    github_rate_limited: 'GitHub’s rate limit for this App was reached; it resets within the hour.',
    github_installation_suspended: 'The App’s installation is suspended on GitHub.',
    github_installation_gone: 'The App was uninstalled on GitHub.',
    github_not_connected: 'GitHub is not connected.',
    repo_not_installed: 'The App is not installed on this repo any more.',
    needs_issues_permission: 'The App can’t read issues yet: update and accept its permissions.',
    error: 'Something went wrong inside Upfund (the server log has the details).',
  };
  return code ? words[code] ?? `GitHub sync failed (${code}).` : null;
}

// ─── Webhooks ──────────────────────────────────────────────────────────────────────────────────

const FULL_NAME = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

/** A verified delivery about a repo (the route checked the signature and the delivery id). */
export async function onWebhook(event: string, payload: Record<string, any>): Promise<string> {
  const full = String(payload.repository?.full_name ?? '');
  if (!['issues', 'issue_comment', 'pull_request'].includes(event) || !FULL_NAME.test(full)) return 'ignored';
  const synced = repoByName('github', full).filter((t) => settingsOf(t).sync);
  if (!synced.length) return 'not_synced';
  // Upfund's own writes come back as events: drop them by the sender's App identity (L3).
  if (senderIsUs(payload.sender)) return 'ignored_own_write';
  for (const tr of synced) db.prepare('UPDATE tracker_repos SET last_webhook_at = ? WHERE project_id = ?').run(nowIso(), tr.project_id);
  // A delivery Upfund can't apply isn't redelivered by GitHub: the repo gets a targeted re-sync
  // (after 1, 5, then 15 minutes) instead of waiting for the next safety-net pass.
  const guarded = async (tr: TrackerRepo, fn: () => Promise<string>) => {
    try {
      return await fn();
    } catch (e) {
      noteFailure(tr.project_id, e instanceof CoreError ? e.code : 'error');
      if (!(e instanceof CoreError)) throw e;
      return 'failed:' + e.code;
    }
  };
  if (event === 'pull_request') {
    const out: string[] = [];
    for (const tr of synced) out.push(await guarded(tr, async () => (pullsFailed(await pullsHandler(tr, { now: new Date() })), await claims.settle(tr, new Date()), 'pulls_triaged')));
    drain().catch(() => null);
    return out.join(',');
  }
  const g = payload.issue as GhIssue | undefined;
  if (!g || !Number.isInteger(g.number)) return 'ignored';
  if (event === 'issue_comment') {
    // Only a new comment is a command, and only on an issue: everything else in it is ignored.
    if (payload.action !== 'created' || g.pull_request) return 'ignored';
    const said: string[] = [];
    for (const tr of synced) said.push(await guarded(tr, () => claims.comment(tr, g.number, payload.comment ?? {}, new Date())));
    drain().catch(() => null);
    return said.join(',');
  }
  const x = toExternal(full, g);
  const out: string[] = [];
  for (const tr of synced) {
    out.push(
      await guarded(tr, async () => {
        const r = await applyIssue(tr, x, { via: 'webhook', sender: typeof payload.sender?.login === 'string' ? payload.sender.login : null });
        publishProject(tr.project_id);
        return r.result;
      }),
    );
  }
  // The writes it queued go out at once when the budget allows (the timer catches the rest).
  drain().catch(() => null);
  return out.join(',');
}


/** Queue the item's status comment if its words changed (the hash of the vetted text). */
export function queueStatus(featureId: string) {
  const link = linkOfFeature(featureId);
  return Boolean(link && writesStatus(trackerRepo(link.project_id)) && queueStatusOf(link));
}
const writesStatus = (tr: TrackerRepo | undefined) => Boolean(tr && settingsOf(tr).sync && settingsOf(tr).statusComment && can('issues', 'write'));
function queueStatusOf(link: TrackerLink, ready?: ReturnType<typeof linkedItems>) {
  if (!link.feature_id || !link.labelled || link.comment_state === 'deleted') return false;
  const text = statusCommentPayload(link.feature_id, boardUrl(), ready?.get(link.feature_id));
  if (!text || text.hash === link.status_hash) return false;
  enqueue('github.statusComment', `status:${link.id}`, { linkId: link.id }, { projectId: link.project_id });
  return true;
}

export function queueRoadmap(projectId: string) {
  const tr = trackerRepo(projectId);
  const s = settingsOf(tr);
  const p = projectRow(projectId);
  if (!tr || !p || !s.sync || !s.roadmapIssue || !can('issues', 'write')) return false;
  const text = roadmapIssuePayload(p.slug, boardUrl());
  if (!text || text.hash === tr.roadmap_hash) return false;
  enqueue('github.roadmapIssue', `roadmap:${projectId}`, { projectId }, { projectId });
  return true;
}

export function publishProject(projectId: string) {
  let n = 0;
  if (writesStatus(trackerRepo(projectId))) {
    // Read together: this runs on every webhook and every pass, for every linked issue.
    const links = db.prepare('SELECT * FROM tracker_links WHERE project_id = ? AND feature_id IS NOT NULL ORDER BY created_at').all(projectId) as unknown as TrackerLink[];
    const ready = linkedItems(projectId);
    const first = new Map<string, TrackerLink>(); // an item has one status comment, on its first issue (linkOfFeature)
    for (const l of links) if (!first.has(l.feature_id!)) first.set(l.feature_id!, l);
    for (const l of first.values()) if (queueStatusOf(l, ready)) n++;
  }
  if (queueRoadmap(projectId)) n++;
  return n;
}
export function publishAll() {
  return trackerRepos().reduce((n, tr) => n + (settingsOf(tr).sync ? publishProject(tr.project_id) : 0), 0);
}

/** Open an issue for an adopted request (items.publishIssue, a confirm). Refused unless vetted. */
export function publishItem(featureId: string) {
  const f = db.prepare('SELECT id, project_id, source, status, hidden, held_reasons FROM features WHERE id = ?').get(featureId) as
    | { id: string; project_id: string; source: string; status: string; hidden: number; held_reasons: string | null }
    | undefined;
  if (!f) throw new CoreError(404, 'feature_not_found');
  const existing = linkOfFeature(featureId);
  if (existing) throw new CoreError(409, 'already_on_github', { issue: existing.number, url: existing.url });
  trackerIssuePayload(featureId, boardUrl()); // refuses an unadopted request at once (H2)
  if (f.hidden || f.held_reasons) throw new CoreError(409, 'not_public', { hint: 'Release or unhide it first: only what the board shows goes to GitHub.' });
  const tr = trackerRepo(f.project_id);
  if (!tr || !settingsOf(tr).sync) throw new CoreError(409, 'sync_off', { hint: 'Turn on issue sync for this project in Settings → GitHub first.' });
  if (!can('issues', 'write')) throw new CoreError(409, 'needs_issues_permission', { hint: 'Accept Issues: read and write for the App on GitHub (Settings → GitHub says where).' });
  const q = enqueue('github.createIssue', `create:${featureId}`, { featureId }, { projectId: f.project_id });
  return { queued: true, job: q.id, repo: tr.repo };
}

// ─── The outbox's GitHub runners ───────────────────────────────────────────────────────────────
// A job can wait an hour for the pace: each runner checks the settings that queued it once more.

registerRunner('github.statusComment', {
  cost: 1,
  async run(p: { linkId: string }, w) {
    const link = linkById(p.linkId);
    if (!link?.feature_id || !link.labelled || link.comment_state === 'deleted') return { skipped: true };
    const s = settingsOf(trackerRepo(link.project_id));
    if (!s.sync || !s.statusComment) return { skipped: 'turned_off' };
    const text = statusCommentPayload(link.feature_id, boardUrl());
    if (!text) return { skipped: 'not_public' };
    if (text.hash === link.status_hash && link.comment_id) return { unchanged: true };
    const r = await github.publish(link.repo, link.number, text, { itemId: link.feature_id, commentId: link.comment_id }, w);
    // A comment the maintainer deleted stays deleted: edited in place, never re-posted.
    if (r.gone) db.prepare("UPDATE tracker_links SET comment_state = 'deleted' WHERE id = ?").run(link.id);
    else db.prepare("UPDATE tracker_links SET comment_id = ?, comment_state = 'posted', status_hash = ?, published_at = ? WHERE id = ?").run(r.commentId, text.hash, nowIso(), link.id);
    return { commentId: r.commentId, gone: r.gone };
  },
});

registerRunner('github.roadmapIssue', {
  cost: 3,
  async run(p: { projectId: string }, w) {
    const tr = trackerRepo(p.projectId);
    const proj = projectRow(p.projectId);
    if (!tr || !proj || !settingsOf(tr).sync || !settingsOf(tr).roadmapIssue) return { skipped: true };
    const text = roadmapIssuePayload(proj.slug, boardUrl());
    if (!text || (text.hash === tr.roadmap_hash && tr.roadmap_issue)) return { unchanged: true };
    const r = await upsertRoadmapIssue(tr.repo, tr.roadmap_issue, text, roadmapMarker(proj.slug), { askedAt: firstQueuedAt(`roadmap:${p.projectId}`) }, w);
    db.prepare('UPDATE tracker_repos SET roadmap_issue = ?, roadmap_hash = ? WHERE project_id = ?').run(r.number, text.hash, p.projectId);
    return r;
  },
});

registerRunner('github.createIssue', {
  cost: 1,
  async run(p: { featureId: string }, w) {
    const f = db.prepare('SELECT id, project_id, source FROM features WHERE id = ?').get(p.featureId) as { id: string; project_id: string; source: string } | undefined;
    if (!f) return { skipped: 'gone' };
    if (linkOfFeature(f.id)) return { skipped: 'already_linked' };
    const tr = trackerRepo(f.project_id);
    const s = settingsOf(tr);
    if (!tr || !s.sync) throw new CoreError(409, 'sync_off'); // asked for by hand: it fails visibly, and Sync now tries it again
    // Built when it is sent, from vetted text only: an item un-adopted meanwhile is refused (H2).
    const text = trackerIssuePayload(f.id, boardUrl());
    const made = await github.create(tr.repo, text, { itemId: f.id, labels: [s.label, ...(f.source === 'visitor' ? ['upfund:community'] : [])], askedAt: firstQueuedAt(`create:${f.id}`) }, w);
    const now = nowIso();
    db.prepare(
      `INSERT INTO tracker_links (id, tracker, repo, number, external_id, project_id, feature_id, direction, state, labelled, url, updated_at, created_at)
       VALUES (?, 'github', ?, ?, ?, ?, ?, 'published', 'open', 1, ?, ?, ?) ON CONFLICT (tracker, repo, number) DO NOTHING`,
    ).run(uid(), tr.repo.toLowerCase(), made.number, made.externalId, f.project_id, f.id, made.url, now, now);
    db.prepare('UPDATE features SET github_repo = ?, github_issue = ? WHERE id = ?').run(tr.repo, made.number, f.id);
    queueStatus(f.id);
    return made;
  },
});

/** Settings → GitHub: what's synced for a project, what's waiting, and when it last ran. */
export function syncState(projectId: string) {
  const tr = trackerRepo(projectId);
  if (!tr) return null;
  const count = (sql: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM tracker_links WHERE project_id = ? AND ${sql}`).get(projectId) as { n: number }).n);
  const held = Number(
    (db.prepare("SELECT COUNT(*) AS n FROM tracker_links l JOIN features f ON f.id = l.feature_id WHERE l.project_id = ? AND f.held_reasons LIKE '%private_repo%' AND f.hidden = 0").get(projectId) as { n: number }).n,
  );
  const [owner, name] = tr.repo.split('/');
  return {
    repo: tr.repo,
    private: Boolean(tr.private),
    settings: settingsOf(tr),
    lastSyncedAt: tr.last_synced_at,
    lastWebhookAt: tr.last_webhook_at,
    lastError: tr.last_error,
    retry: {
      /** healthy, retrying (a re-sync is scheduled) or failed (it stopped: Sync now). */
      state: tr.retry_state ?? 'healthy',
      failures: tr.retry_failures,
      attempt: tr.retry_attempts,
      of: RETRY_MINUTES.length,
      nextAt: tr.retry_at,
      since: tr.retry_since,
      error: tr.retry_error,
      message: failureWords(tr.retry_error),
    },
    issues: {
      imported: count("direction = 'imported'"),
      published: count("direction = 'published'"),
      unlabelled: count('labelled = 0'),
      statusComments: count("comment_state = 'posted'"),
      waitingForConfirm: held,
    },
    roadmapIssue: tr.roadmap_issue ? { number: tr.roadmap_issue, url: `https://github.com/${owner}/${name}/issues/${tr.roadmap_issue}` } : null,
  };
}

/** The synced issues of a project (numbers, links and states; the words are on the items). */
export function issuesOf(projectId: string) {
  return (
    db
      .prepare(
        `SELECT l.number, l.url, l.direction, l.state, l.state_reason, l.labelled, l.plus_ones, l.comment_state, l.feature_id, f.number AS item_number, f.status AS item_status, f.held_reasons, f.hidden
           FROM tracker_links l LEFT JOIN features f ON f.id = l.feature_id WHERE l.project_id = ? ORDER BY l.number`,
      )
      .all(projectId) as Record<string, unknown>[]
  ).map((r) => ({ ...r, labelled: Boolean(r.labelled), hidden: Boolean(r.hidden), held_reasons: typeof r.held_reasons === 'string' ? r.held_reasons.split(',') : [] }));
}

/** L8: the maintainer confirms publishing an issue from a private repo on the public board. */
export function confirmPrivateIssue(featureId: string) {
  const link = linkOfFeature(featureId);
  const f = db.prepare('SELECT held_reasons FROM features WHERE id = ?').get(featureId) as { held_reasons: string | null } | undefined;
  if (!link || !f) throw new CoreError(404, 'feature_not_found');
  const reasons = (f.held_reasons ?? '').split(',').filter(Boolean);
  if (!reasons.includes('private_repo')) throw new CoreError(409, 'not_waiting_for_confirm');
  const rest = reasons.filter((r) => r !== 'private_repo');
  db.prepare('UPDATE features SET held_reasons = ? WHERE id = ?').run(rest.length ? rest.join(',') : null, featureId);
  db.prepare('UPDATE tracker_links SET confirmed_at = ? WHERE id = ?').run(nowIso(), link.id);
  logDecision({ projectId: link.project_id, featureId, subject: 'request', subjectId: featureId, action: 'release', actor: 'maintainer', signals: { reasons: ['private_repo'], issue: link.number } });
  queueStatus(featureId);
  return { id: featureId, published: rest.length === 0, stillHeld: rest };
}

export { repoPath };
