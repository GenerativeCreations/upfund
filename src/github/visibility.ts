import { CoreError } from '../core';
import { db } from '../db';
import { asInstallation, installedOn } from './app';
import { github, publicBudgetLow } from './client';
import { parseGitHub } from './names';

export type Visibility = 'public' | 'private' | 'unknown' | 'not_github';
export type Reason = 'public' | 'private' | 'not_found' | 'rate_limited' | 'unreachable' | 'error' | 'not_github';

export interface RepoCheck {
  /** owner/repo as checked, or null for a link that isn't a GitHub repo. */
  repo: string | null;
  visibility: Visibility;
  reason: Reason;
  checkedAt: string;
}

/** A verdict is reused this long, so a form, its confirm and its run make one call between them. */
const FRESH_MS = 10 * 60_000;
const key = (repo: string) => `github:visibility:${repo.toLowerCase()}`;

function remember(c: RepoCheck) {
  if (!c.repo) return c;
  db.prepare('INSERT INTO cache (key, value, fetched_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, fetched_at = excluded.fetched_at').run(key(c.repo), JSON.stringify(c), c.checkedAt);
  return c;
}

/** A link on github.com that isn't a repo Upfund can name (an odd path): never assumed public. */
function onGitHub(url: string) {
  try {
    return ['github.com', 'www.github.com'].includes(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** The last verdict for a link, however old (for words on a confirm page); null when never checked. */
export function lastCheck(url: string | null | undefined): RepoCheck | null {
  const r = url ? parseGitHub(url) : null;
  if (!url) return null;
  if (!r?.repo) return onGitHub(url) ? { repo: null, visibility: 'unknown', reason: 'not_found', checkedAt: new Date().toISOString() } : { repo: null, visibility: 'not_github', reason: 'not_github', checkedAt: new Date().toISOString() };
  const row = db.prepare('SELECT value FROM cache WHERE key = ?').get(key(`${r.owner}/${r.repo}`)) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as RepoCheck) : null;
}

/** The public lookup's cached account listing, when fresh: public repos only, so a hit is proof. */
function fromLookupCache(owner: string, repo: string): 'public' | 'missing' | null {
  const row = db.prepare('SELECT value, fetched_at FROM cache WHERE key = ?').get(`github:public:${owner.toLowerCase()}`) as { value: string; fetched_at: string } | undefined;
  if (!row || Date.now() - Date.parse(row.fetched_at) > FRESH_MS) return null;
  const v = JSON.parse(row.value) as { account: unknown; repos: { name: string; private: boolean }[] };
  if (!v.account) return 'missing';
  return v.repos.some((x) => x.name.toLowerCase() === repo.toLowerCase() && !x.private) ? 'public' : null;
}

const failed = (e: unknown): Reason => (e instanceof CoreError && e.code === 'github_rate_limited' ? 'rate_limited' : e instanceof CoreError && e.code === 'github_unreachable' ? 'unreachable' : 'error');

/**
 * Check a repo link now (or reuse a verdict younger than ten minutes). Never throws for GitHub's
 * sake: every failure is an answer, `unknown`, which needs the tick.
 */
export async function checkRepo(url: string | null | undefined, o: { fresh?: boolean } = {}): Promise<RepoCheck | null> {
  if (!url) return null;
  const ref = parseGitHub(url);
  const now = new Date().toISOString();
  if (!ref?.repo) return onGitHub(url) ? { repo: null, visibility: 'unknown', reason: 'not_found', checkedAt: now } : { repo: null, visibility: 'not_github', reason: 'not_github', checkedAt: now };
  const full = `${ref.owner}/${ref.repo}`;
  const last = lastCheck(url);
  if (!o.fresh && last && Date.now() - Date.parse(last.checkedAt) < FRESH_MS) return last;
  const verdict = (visibility: Visibility, reason: Reason) => remember({ repo: full, visibility, reason, checkedAt: now });

  // 1. Connected: what the installation sees (private repos included).
  const inst = installedOn();
  if (inst && !inst.suspended && inst.account.toLowerCase() === ref.owner.toLowerCase()) {
    try {
      const r = await asInstallation<{ private?: boolean }>(`/repos/${ref.owner}/${ref.repo}`);
      if (r.status === 200) return r.json?.private === false ? verdict('public', 'public') : verdict('private', 'private');
    } catch {
      /* fall through to the public answer */
    }
  }
  // 2. The public API, through the lookup's cache first.
  const cached = fromLookupCache(ref.owner, ref.repo);
  if (cached === 'public') return verdict('public', 'public');
  if (cached === 'missing') return verdict('unknown', 'not_found');
  try {
    const r = await github<{ private?: boolean }>(`/repos/${ref.owner}/${ref.repo}`, { kind: 'public' });
    if (r.status === 404) return verdict('unknown', 'not_found');
    return r.json?.private === false ? verdict('public', 'public') : verdict('private', 'private');
  } catch (e) {
    return verdict('unknown', failed(e));
  }
}

/** Private, or not confirmed public: linking it on a public board needs the explicit tick. */
export const needsTick = (c: RepoCheck | null) => Boolean(c && (c.visibility === 'private' || c.visibility === 'unknown'));

/** The tick's words, the same for the form, the refusal and the confirm card. */
export function tickWording(c: RepoCheck) {
  if (!c.repo) return 'GitHub doesn’t show this link as a public repo. If it’s private, its name and link will appear on your public board.';
  if (c.visibility === 'private') return `${c.repo} is a private repo on GitHub. If you link it, its name and link will appear on your public board.`;
  const why = c.reason === 'rate_limited' ? ' (GitHub’s lookup limit was reached, so it couldn’t be checked)' : c.reason === 'unreachable' || c.reason === 'error' ? ' (GitHub couldn’t be reached to check)' : '';
  return `GitHub doesn’t show ${c.repo} publicly${why}. If it’s private, its name and link will appear on your public board.`;
}

/** Refuse a link GitHub hasn't confirmed public unless the maintainer ticked the box. */
export function requireTick(c: RepoCheck | null, confirmed: boolean | undefined) {
  if (!c || !needsTick(c) || confirmed === true) return;
  throw new CoreError(409, 'private_repo_needs_confirm', {
    repo: c.repo,
    visibility: c.visibility,
    reason: c.reason,
    wording: tickWording(c),
    hint: `${tickWording(c)} Pass confirmPrivate: true if that's what the maintainer wants.`,
  });
}

/** Record what GitHub said on the project (shown in Settings → Project). */
export function recordVisibility(projectId: string, c: RepoCheck | null) {
  db.prepare('UPDATE projects SET repo_visibility = ?, repo_checked_at = ? WHERE id = ?').run(c?.visibility ?? null, c?.checkedAt ?? null, projectId);
}

/**
 * Check every project's repo link again. Only called when GitHub is connected (after installing,
 * and on each sync pass): no background calls to GitHub's public API otherwise. A repo outside the
 * installation is read through that API, so once its hourly budget is down to the reserve the last
 * answer stands until a later pass.
 */
export async function recheckProjects() {
  const inst = installedOn();
  if (!inst) return [];
  const rows = db.prepare('SELECT id, repo_url FROM projects WHERE repo_url IS NOT NULL').all() as { id: string; repo_url: string }[];
  const out: { projectId: string; visibility: Visibility | null }[] = [];
  for (const p of rows) {
    const owner = parseGitHub(p.repo_url)?.owner.toLowerCase();
    if (owner && owner !== inst.account.toLowerCase() && publicBudgetLow()) continue;
    const c = await checkRepo(p.repo_url, { fresh: true });
    recordVisibility(p.id, c);
    out.push({ projectId: p.id, visibility: c?.visibility ?? null });
  }
  return out;
}
