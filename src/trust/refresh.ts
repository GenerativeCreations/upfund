/**
 * Reading the circles of trust from GitHub and keeping them (src/trust/sources.ts builds them).
 *
 *   files     public VOUCHED.td files, read WITHOUT signing in through the same public client and
 *             budget as import (server-built paths only), with their ETag: a re-read that finds
 *             nothing new is a 304, which GitHub doesn't count. Re-read on the project's interval
 *             (daily by default) or by "refresh now". The App has no Contents permission, so a
 *             private repo's file can't be read: the maintainer pastes the list instead.
 *   repos     "maintains a repo" = the repo is the person's own (on their account, not a fork, not
 *             archived), checked from their public repo list (the 100 most recently pushed); Upfund
 *             reads the files of the three most-starred of those. Organisation repos they help run
 *             count only when the maintainer names them as trusted sources.
 *   ring 0    collaborators with write access to the project's repo, from the collaborators API
 *             through the maintainer's App (as M1 checks a closer); not connected: the repo's owner.
 *   budget    each refresh makes at most MAX_CALLS public calls and leaves RESERVE of GitHub's hourly
 *             60 for imports; what's left is read on the next pass (partial).
 *
 * The result is kept per project in `trust_people` (ring, weight, path, denouncements), which triage
 * reads without calling GitHub.
 */
import { CoreError } from '../core';
import { db } from '../db';
import { asInstallation, can, installedOn } from '../github/app';
import { github, publicBudgetLow, rateLimitOf } from '../github/client';
import { isLogin, isRepoName, parseGitHub } from '../github/names';
import { trackerRepo } from '../trackers/store';
import { buildCircle, type FileRef, type ListInput, type Person } from './sources';
import { trustOf, type TrustSettings } from './settings';
import { githubEntries, parseVouchFile } from './vouchfile';

db.exec(`
  CREATE TABLE IF NOT EXISTS trust_files (
    repo TEXT NOT NULL,
    path TEXT NOT NULL,
    status TEXT NOT NULL,
    text TEXT,
    sha TEXT,
    etag TEXT,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (repo, path)
  );
  CREATE TABLE IF NOT EXISTS trust_accounts (
    login TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    repos TEXT,
    etag TEXT,
    fetched_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS trust_state (
    project_id TEXT PRIMARY KEY,
    refreshed_at TEXT,
    partial INTEGER NOT NULL DEFAULT 0,
    collaborators TEXT,
    collaborators_status TEXT,
    merged TEXT,
    merged_status TEXT,
    error TEXT
  );
  CREATE TABLE IF NOT EXISTS trust_people (
    project_id TEXT NOT NULL,
    login TEXT NOT NULL,
    handle TEXT NOT NULL,
    ring INTEGER,
    weight REAL NOT NULL DEFAULT 0,
    path TEXT NOT NULL,
    source TEXT,
    denounced TEXT,
    warnings TEXT,
    computed_at TEXT NOT NULL,
    PRIMARY KEY (project_id, login)
  );
`);

/** The two places Vouch reads, in its order. */
export const VOUCH_PATHS = ['VOUCHED.td', '.github/VOUCHED.td'] as const;
export const REPOS_PER_PERSON = 3;
export const MAX_KEEPERS = 50;
export const MAX_CALLS = 45;
const FILE_MAX = 256 * 1024;
const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const lc = (s: string) => s.toLowerCase();

interface FileRow {
  repo: string;
  path: string;
  status: 'found' | 'missing' | 'private' | 'too_big' | 'unreadable';
  text: string | null;
  sha: string | null;
  etag: string | null;
  fetched_at: string;
}
interface AccountRow {
  login: string;
  status: 'found' | 'missing';
  repos: string | null;
  etag: string | null;
  fetched_at: string;
}

/** One refresh pass: what it has read already, how old a cached read may be, and its budget. */
interface Pass {
  hours: number;
  force: boolean;
  budget: Budget;
  done: Set<string>;
}

/** One refresh pass's public calls: capped, and stopping early when GitHub's hourly budget runs low. */
class Budget {
  calls = 0;
  stopped: string | null = null;
  constructor(readonly max = MAX_CALLS) {}
  ok() {
    if (this.stopped) return false;
    if (this.calls >= this.max) return !(this.stopped = 'call_cap');
    if (publicBudgetLow()) return !(this.stopped = 'github_budget_low');
    this.calls++;
    return true;
  }
}

const fileRow = (repo: string, path: string) => db.prepare('SELECT * FROM trust_files WHERE repo = ? AND path = ?').get(lc(repo), path) as FileRow | undefined;
const saveFile = (r: Omit<FileRow, 'fetched_at'>) =>
  db
    .prepare('INSERT INTO trust_files (repo, path, status, text, sha, etag, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (repo, path) DO UPDATE SET status = excluded.status, text = excluded.text, sha = excluded.sha, etag = excluded.etag, fetched_at = excluded.fetched_at')
    .run(lc(r.repo), r.path, r.status, r.text, r.sha, r.etag, nowIso());
const stale = (fetchedAt: string | undefined, hours: number, force: boolean) => force || !fetchedAt || Date.now() - Date.parse(fetchedAt) >= hours * 3_600_000;

/** A repo's file at one path: from the cache while fresh, else from GitHub (conditional on its ETag). */
async function readFile(repo: string, path: string, o: Pass): Promise<FileRow | undefined> {
  const row = fileRow(repo, path);
  const key = `${lc(repo)}/${path}`;
  // Once per pass: the project's own list is also its owner's repo, and read once.
  if (row && (o.done.has(key) || !stale(row.fetched_at, o.hours, o.force))) return row;
  o.done.add(key);
  const [owner, name] = repo.split('/');
  if (!isLogin(owner) || !isRepoName(name)) return undefined;
  if (!o.budget.ok()) return row;
  try {
    const r = await github<{ content?: string; encoding?: string; sha?: string; size?: number; type?: string }>(`/repos/${owner}/${name}/contents/${path}`, { kind: 'public', etag: row?.status === 'found' ? row.etag : null });
    if (r.status === 304 && row) {
      saveFile({ ...row });
      return fileRow(repo, path);
    }
    if (r.status === 404) saveFile({ repo, path, status: 'missing', text: null, sha: null, etag: null });
    else if (r.json?.type !== 'file' || r.json.encoding !== 'base64' || typeof r.json.content !== 'string') saveFile({ repo, path, status: 'unreadable', text: null, sha: null, etag: null });
    else if (Number(r.json.size) > FILE_MAX) saveFile({ repo, path, status: 'too_big', text: null, sha: String(r.json.sha ?? ''), etag: r.etag ?? null });
    else saveFile({ repo, path, status: 'found', text: Buffer.from(r.json.content, 'base64').toString('utf8'), sha: typeof r.json.sha === 'string' ? r.json.sha : null, etag: r.etag ?? null });
    return fileRow(repo, path);
  } catch (e) {
    if (e instanceof CoreError && e.code === 'github_rate_limited') o.budget.stopped = 'github_rate_limited';
    return row;
  }
}

/** A repo's vouch list: VOUCHED.td, else .github/VOUCHED.td (the second is read only when the first is missing). */
async function readList(repo: string, o: Pass): Promise<FileRow | undefined> {
  // Where it was found last time first: a conditional re-read of it is free (a 304).
  const order = fileRow(repo, VOUCH_PATHS[1])?.status === 'found' ? [VOUCH_PATHS[1], VOUCH_PATHS[0]] : [...VOUCH_PATHS];
  const first = await readFile(repo, order[0], o);
  if (first?.status === 'found' || !first) return first;
  return (await readFile(repo, order[1], o)) ?? first;
}
/** A list already read (no network), for building the circle. */
function cachedList(repo: string): FileRow | undefined {
  for (const p of VOUCH_PATHS) {
    const r = fileRow(repo, p);
    if (r?.status === 'found') return r;
  }
  return fileRow(repo, VOUCH_PATHS[1]) ?? fileRow(repo, VOUCH_PATHS[0]);
}
const refOf = (r: FileRow): FileRef => ({ repo: r.repo, path: r.path, sha: r.sha, etag: r.etag });
const listOf = (r: FileRow | undefined): ListInput | null => (r?.status === 'found' && r.text !== null ? { file: refOf(r), entries: githubEntries(parseVouchFile(r.text)) } : null);

/** The repos a person maintains that Upfund reads: their own, not forks, not archived, most-starred first. */
async function maintainedRepos(login: string, o: Pass): Promise<string[]> {
  if (!isLogin(login)) return [];
  const row = db.prepare('SELECT * FROM trust_accounts WHERE login = ?').get(lc(login)) as AccountRow | undefined;
  if (row && (o.done.has(`@${lc(login)}`) || !stale(row.fetched_at, o.hours, o.force))) return row.repos ? (JSON.parse(row.repos) as string[]) : [];
  o.done.add(`@${lc(login)}`);
  if (!o.budget.ok()) return row?.repos ? (JSON.parse(row.repos) as string[]) : [];
  try {
    const r = await github<{ name?: string; owner?: { login?: string }; fork?: boolean; archived?: boolean; private?: boolean; stargazers_count?: number }[]>(`/users/${login}/repos?per_page=100&sort=pushed`, { kind: 'public', etag: row?.etag });
    let repos: string[];
    if (r.status === 304 && row) repos = row.repos ? (JSON.parse(row.repos) as string[]) : [];
    else if (r.status === 404 || !Array.isArray(r.json)) repos = [];
    else
      repos = r.json
        .filter((x) => lc(String(x.owner?.login ?? '')) === lc(login) && !x.fork && !x.archived && !x.private && isRepoName(String(x.name ?? '')))
        .sort((a, b) => Number(b.stargazers_count ?? 0) - Number(a.stargazers_count ?? 0))
        .slice(0, REPOS_PER_PERSON)
        .map((x) => `${login}/${x.name}`);
    db.prepare('INSERT INTO trust_accounts (login, status, repos, etag, fetched_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (login) DO UPDATE SET status = excluded.status, repos = excluded.repos, etag = excluded.etag, fetched_at = excluded.fetched_at').run(
      lc(login),
      r.status === 404 ? 'missing' : 'found',
      JSON.stringify(repos),
      r.etag ?? null,
      nowIso(),
    );
    return repos;
  } catch (e) {
    if (e instanceof CoreError && e.code === 'github_rate_limited') o.budget.stopped = 'github_rate_limited';
    return row?.repos ? (JSON.parse(row.repos) as string[]) : [];
  }
}
const cachedRepos = (login: string) => {
  const row = db.prepare('SELECT repos FROM trust_accounts WHERE login = ?').get(lc(login)) as { repos: string | null } | undefined;
  return row?.repos ? (JSON.parse(row.repos) as string[]) : [];
};

// ─── The project ─────────────────────────────────────────────────────────────────────────────────

interface ProjectRepo {
  id: string;
  repo: string | null;
  owner: string | null;
  /** GitHub says the repo is private (so its file can't be read without Contents). */
  private: boolean;
}
function projectRepo(projectId: string): ProjectRepo {
  const p = db.prepare('SELECT id, repo_url, repo_visibility FROM projects WHERE id = ?').get(projectId) as { id: string; repo_url: string | null; repo_visibility: string | null } | undefined;
  if (!p) throw new CoreError(404, 'project_not_found');
  const ref = p.repo_url ? parseGitHub(p.repo_url) : null;
  const tr = trackerRepo(projectId);
  return { id: p.id, repo: ref?.repo ? `${ref.owner}/${ref.repo}` : null, owner: ref?.owner ?? null, private: p.repo_visibility === 'private' || Boolean(tr?.private) };
}

interface StateRow {
  project_id: string;
  refreshed_at: string | null;
  partial: number;
  collaborators: string | null;
  collaborators_status: string | null;
  merged: string | null;
  merged_status: string | null;
  error: string | null;
}
export const stateOf = (projectId: string) => db.prepare('SELECT * FROM trust_state WHERE project_id = ?').get(projectId) as StateRow | undefined;
function saveState(projectId: string, patch: Partial<StateRow>) {
  const cur = stateOf(projectId) ?? { project_id: projectId, refreshed_at: null, partial: 0, collaborators: null, collaborators_status: null, merged: null, merged_status: null, error: null };
  const n = { ...cur, ...patch };
  db.prepare(
    `INSERT INTO trust_state (project_id, refreshed_at, partial, collaborators, collaborators_status, merged, merged_status, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (project_id) DO UPDATE SET refreshed_at = excluded.refreshed_at, partial = excluded.partial, collaborators = excluded.collaborators, collaborators_status = excluded.collaborators_status, merged = excluded.merged, merged_status = excluded.merged_status, error = excluded.error`,
  ).run(n.project_id, n.refreshed_at, n.partial, n.collaborators, n.collaborators_status, n.merged, n.merged_status, n.error);
}

/** The App can speak for this repo (installed on its owner's account). */
const appCovers = (p: ProjectRepo) => {
  const inst = installedOn();
  return Boolean(p.repo && inst && !inst.suspended && lc(inst.account) === lc(p.owner ?? ''));
};

/** Ring 0: write access, from the collaborators API through the App; not connected, the repo's owner. */
async function readCollaborators(p: ProjectRepo) {
  if (!p.repo) return saveState(p.id, { collaborators: '[]', collaborators_status: 'no_repo' });
  if (!appCovers(p) || !can('metadata', 'read')) return saveState(p.id, { collaborators: JSON.stringify([{ login: p.owner, permission: 'owner' }]), collaborators_status: 'owner_only' });
  try {
    const all: { login: string; permission: string }[] = [];
    for (let page = 1; page <= 3; page++) {
      const r = await asInstallation<{ login?: string; permissions?: { admin?: boolean; maintain?: boolean; push?: boolean } }[]>(`/repos/${p.repo}/collaborators?affiliation=all&per_page=100&page=${page}`);
      const list = Array.isArray(r.json) ? r.json : [];
      for (const c of list) {
        const login = String(c.login ?? '');
        if (!isLogin(login)) continue;
        const permission = c.permissions?.admin ? 'admin' : c.permissions?.maintain ? 'maintain' : c.permissions?.push ? 'write' : null;
        if (permission) all.push({ login, permission });
      }
      if (list.length < 100) break;
    }
    saveState(p.id, { collaborators: JSON.stringify(all), collaborators_status: 'read' });
  } catch (e) {
    saveState(p.id, { collaborators_status: `failed:${e instanceof CoreError ? e.code : 'error'}` });
  }
}

/** Ring 1, when turned on: authors of pull requests merged into the repo (the latest 300 closed). */
async function readMerged(p: ProjectRepo, s: TrustSettings) {
  if (!s.mergedPrs) return saveState(p.id, { merged: null, merged_status: 'off' });
  if (!appCovers(p) || !can('pull_requests', 'read')) return saveState(p.id, { merged: '[]', merged_status: 'needs_github' });
  try {
    const merged: { login: string; number: number }[] = [];
    for (let page = 1; page <= 3; page++) {
      const r = await asInstallation<{ number?: number; merged_at?: string | null; user?: { login?: string } }[]>(`/repos/${p.repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`);
      const list = Array.isArray(r.json) ? r.json : [];
      for (const x of list) if (x.merged_at && isLogin(String(x.user?.login ?? '')) && Number.isInteger(x.number)) merged.push({ login: String(x.user!.login), number: Number(x.number) });
      if (list.length < 100) break;
    }
    saveState(p.id, { merged: JSON.stringify(merged), merged_status: 'read' });
  } catch (e) {
    saveState(p.id, { merged_status: `failed:${e instanceof CoreError ? e.code : 'error'}` });
  }
}

/** The project's own list: its repo's file, or the pasted list when the file can't be read. */
function ownList(p: ProjectRepo, s: TrustSettings) {
  const row = p.repo && !p.private ? cachedList(p.repo) : undefined;
  if (row?.status === 'found' && row.text !== null) return { file: refOf(row), pasted: false, entries: githubEntries(parseVouchFile(row.text)), text: row.text };
  if (s.pasted && (!p.repo || p.private || !row || row.status !== 'found')) return { file: null, pasted: true, entries: githubEntries(parseVouchFile(s.pasted)), text: s.pasted };
  return null;
}

/** Build the circle from what's cached (no network). */
export function circleFromCache(projectId: string) {
  const s = trustOf(projectId);
  const p = projectRepo(projectId);
  const st = stateOf(projectId);
  const own = ownList(p, s);
  const listsOf = (login: string) => cachedRepos(login).map((r) => listOf(cachedList(r))).filter((x): x is ListInput => x !== null);
  return buildCircle({
    repo: p.repo,
    collaborators: st?.collaborators ? (JSON.parse(st.collaborators) as { login: string | null; permission: string }[]).filter((c): c is { login: string; permission: string } => Boolean(c.login)) : p.owner ? [{ login: p.owner, permission: 'owner' }] : [],
    own: own ? { file: own.file, pasted: own.pasted, entries: own.entries } : null,
    merged: s.mergedPrs && st?.merged ? (JSON.parse(st.merged) as { login: string; number: number }[]) : null,
    named: s.sources.map((r) => listOf(cachedList(r))).filter((x): x is ListInput => x !== null),
    maintained: listsOf,
    depth: s.depth,
    weights: s.weights,
  });
}

/** Keep the circle for triage to read. */
function materialise(projectId: string, people: Map<string, Person>) {
  const t = nowIso();
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM trust_people WHERE project_id = ?').run(projectId);
    const ins = db.prepare('INSERT INTO trust_people (project_id, login, handle, ring, weight, path, source, denounced, warnings, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const p of people.values()) ins.run(projectId, p.login, p.handle, p.ring, p.weight, JSON.stringify(p.path), p.source, p.denounced ? JSON.stringify(p.denounced) : null, p.warnings.length ? JSON.stringify(p.warnings) : null, t);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * Read what's stale (or everything, with `force`), then rebuild and keep the circle. Only the
 * people who extend the network have their repos read: a Sybil clique outside it costs nothing.
 */
export async function refreshTrust(projectId: string, o: { force?: boolean; maxCalls?: number } = {}) {
  const s = trustOf(projectId);
  if (!s.enabled) {
    db.prepare('DELETE FROM trust_people WHERE project_id = ?').run(projectId);
    return { enabled: false as const };
  }
  const p = projectRepo(projectId);
  const budget = new Budget(o.maxCalls ?? MAX_CALLS);
  const opts: Pass = { hours: s.refreshHours, force: Boolean(o.force), budget, done: new Set() };
  await readCollaborators(p);
  await readMerged(p, s);
  if (p.repo && !p.private) await readList(p.repo, opts);
  // Stage by stage: who is in rings 0/1 decides whose repos are read next.
  let circle = circleFromCache(projectId);
  const keepers = (rings: number[]) =>
    [...circle.people.values()]
      .filter((x) => x.ring !== null && rings.includes(x.ring) && !x.denounced)
      .sort((a, b) => a.ring! - b.ring! || a.login.localeCompare(b.login))
      .slice(0, MAX_KEEPERS)
      .map((x) => x.handle);
  if (s.depth >= 2) {
    for (const k of keepers([0, 1])) for (const r of await maintainedRepos(k, opts)) await readList(r, opts);
    for (const r of s.sources) await readList(r, opts);
    circle = circleFromCache(projectId);
    if (s.depth >= 3) {
      for (const k of keepers([2])) for (const r of await maintainedRepos(k, opts)) await readList(r, opts);
      circle = circleFromCache(projectId);
    }
  }
  materialise(projectId, circle.people);
  saveState(projectId, { refreshed_at: nowIso(), partial: budget.stopped ? 1 : 0, error: budget.stopped });
  return { enabled: true as const, people: circle.people.size, calls: budget.calls, partial: Boolean(budget.stopped), stopped: budget.stopped };
}

/** Rebuild from the cache only (after a settings change that reads nothing new). */
export function recompute(projectId: string) {
  if (!trustOf(projectId).enabled) return void db.prepare('DELETE FROM trust_people WHERE project_id = ?').run(projectId);
  materialise(projectId, circleFromCache(projectId).people);
}

/** What the timer runs: each project whose lists are due (its interval), or whose last pass was cut short. */
export async function trustDue(now = Date.now()) {
  const out: { projectId: string; partial?: boolean; error?: string }[] = [];
  const projects = db.prepare('SELECT id, trust FROM projects WHERE archived_at IS NULL AND trust IS NOT NULL').all() as { id: string; trust: string }[];
  for (const pr of projects) {
    const s = trustOf(pr.id);
    if (!s.enabled) continue;
    const st = stateOf(pr.id);
    const due = !st?.refreshed_at || st.partial || now - Date.parse(st.refreshed_at) >= s.refreshHours * 3_600_000;
    if (!due) continue;
    try {
      const r = await refreshTrust(pr.id);
      out.push({ projectId: pr.id, partial: 'partial' in r ? r.partial : false });
    } catch (e) {
      out.push({ projectId: pr.id, error: e instanceof CoreError ? e.code : 'error' });
    }
  }
  return out;
}

export { cachedList, cachedRepos, projectRepo };

/** trust.sources: every source, what it read, when, and how many people it brings in. */
export function trustSources(projectId: string) {
  const s = trustOf(projectId);
  const p = projectRepo(projectId);
  const st = stateOf(projectId);
  const circle = circleFromCache(projectId);
  const people = [...circle.people.values()];
  const count = (name: string, ring?: number) => people.filter((x) => x.source === name && x.ring !== null && (ring === undefined || x.ring === ring)).length;
  const fileInfo = (r: FileRow | undefined) => (r ? { path: r.path, status: r.status, sha: r.sha, etag: r.etag, fetchedAt: r.fetched_at, people: r.status === 'found' && r.text !== null ? [...githubEntries(parseVouchFile(r.text)).values()].filter((e) => !e.denounced).length : 0 } : { status: 'not_read' });
  const ownRow = p.repo && !p.private ? cachedList(p.repo) : undefined;
  const ownStatus = p.private || !p.repo ? (s.pasted ? 'pasted' : p.repo ? 'private' : 'no_repo') : ownRow?.status === 'found' ? 'found' : s.pasted && ownRow ? 'pasted' : (ownRow?.status ?? 'not_read');
  const keepers = people.filter((x) => x.ring !== null && x.ring <= (s.depth >= 3 ? 2 : 1) && !x.denounced);
  return {
    enabled: s.enabled,
    depth: s.depth,
    weights: { ring0: 1, ...s.weights },
    refreshHours: s.refreshHours,
    refreshedAt: st?.refreshed_at ?? null,
    partial: Boolean(st?.partial),
    stoppedBecause: st?.error ?? null,
    rateLimit: rateLimitOf('public'),
    counts: { ring0: people.filter((x) => x.ring === 0).length, ring1: people.filter((x) => x.ring === 1).length, ring2: people.filter((x) => x.ring === 2).length, ring3: people.filter((x) => x.ring === 3).length, denounced: people.filter((x) => x.denounced).length, warnings: people.filter((x) => x.warnings.length).length },
    sources: [
      { name: 'collaborators', ring: 0, repo: p.repo, status: st?.collaborators_status ?? 'not_read', people: count('collaborators'), note: st?.collaborators_status === 'owner_only' ? 'GitHub is not connected for this repo: only its owner counts as ring 0.' : null },
      {
        name: 'own_list',
        ring: 1,
        repo: p.repo,
        status: ownStatus,
        file: ownStatus === 'found' ? fileInfo(ownRow) : null,
        people: count('own_list'),
        denounced: people.filter((x) => x.denounced).length,
        note:
          ownStatus === 'private'
            ? `${p.repo} is private: Upfund can't read its VOUCHED.td without Contents: read, which its GitHub App never asks for. Paste the list instead.`
            : ownStatus === 'pasted' && p.private
              ? `${p.repo} is private: Upfund can't read its VOUCHED.td without Contents: read, which its GitHub App never asks for, so it uses the list you pasted. Paste it again when the file changes.`
            : ownStatus === 'missing'
              ? `No VOUCHED.td or .github/VOUCHED.td in ${p.repo} yet. "Vouch for" gives your agent the file to add.`
              : ownStatus === 'no_repo'
                ? 'This project has no GitHub repo: paste a list, or set the repo in Settings → project.'
                : null,
      },
      { name: 'merged_prs', ring: 1, enabled: s.mergedPrs, status: s.mergedPrs ? (st?.merged_status ?? 'not_read') : 'off', people: count('merged_prs') },
      {
        name: 'maintained',
        ring: s.depth >= 3 ? '2-3' : 2,
        enabled: s.depth >= 2,
        files: s.depth >= 2 ? keepers.flatMap((k) => cachedRepos(k.login).map((r) => ({ by: k.handle, repo: r, ...fileInfo(cachedList(r)) }))) : [],
        people: count('maintained'),
      },
      { name: 'named', ring: 2, enabled: s.depth >= 2, files: s.sources.map((r) => ({ repo: r, ...fileInfo(cachedList(r)) })), people: count('named') },
    ],
  };
}
