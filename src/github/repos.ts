/**
 * Repositories, as the New project screen and the agent see them: a GitHub account's public repos
 * (GitHub's public REST API, no sign-in, cached briefly), mapped to what Upfund needs and to the
 * `projects.create` input each one suggests. Descriptions are the repo owner's public words: kept
 * as plain text (cleaned like any other text) and returned to agents as untrusted data, because
 * anyone can type anyone's username here.
 */
import { CoreError } from '../core';
import { db } from '../db';
import { cleanText } from '../votes/text';
import { github, rateLimitOf, type RateLimit } from './client';
import { homepageOf, repoKey, repoUrl, slugOf, type GitHubRef } from './names';

export { homepageOf } from './names';

/** How long a public lookup is reused, so a busy screen doesn't spend GitHub's 60 an hour. */
const FRESH_MS = 10 * 60_000;
const MISSING_MS = 2 * 60_000;
const TAGLINE_MAX = 200;

/** A repo as GitHub describes it (the fields Upfund reads). */
export interface GitHubRepo {
  name: string;
  owner: { login: string; type?: string };
  description: string | null;
  homepage: string | null;
  fork: boolean;
  archived: boolean;
  private: boolean;
  stargazers_count?: number;
  language?: string | null;
  pushed_at?: string | null;
}

export interface Repo {
  owner: string;
  name: string;
  fullName: string;
  /** The repo owner's words, cleaned to plain text. */
  description: string | null;
  homepage: string | null;
  /** Built by Upfund from the checked names, never copied from GitHub's answer. */
  url: string;
  fork: boolean;
  archived: boolean;
  private: boolean;
  stars: number;
  language: string | null;
  pushedAt: string | null;
}

export interface RepoChoice extends Repo {
  /** The Upfund project already linked to this repo, if any. */
  project: string | null;
  /** The `projects.create` input this repo suggests, to review before creating. */
  suggested: { slug: string; name: string; tagline?: string; repoUrl: string; siteUrl?: string; slugTaken: boolean };
}

/** One line of at most 200 characters, cut at a word where possible. */
function oneLine(s: string | null) {
  if (!s) return undefined;
  if (s.length <= TAGLINE_MAX) return s;
  const cut = s.slice(0, TAGLINE_MAX - 1);
  return (cut.lastIndexOf(' ') > 120 ? cut.slice(0, cut.lastIndexOf(' ')) : cut) + '…';
}

export function toRepo(r: GitHubRepo, owner: string): Repo | null {
  const name = String(r?.name ?? '');
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(name)) return null;
  const description = cleanText(r.description ?? '', { max: 1000 }).text.slice(0, 1000) || null;
  return {
    owner,
    name,
    fullName: `${owner}/${name}`,
    description,
    homepage: homepageOf(r.homepage),
    url: repoUrl(owner, name),
    fork: r.fork === true,
    archived: r.archived === true,
    private: r.private === true,
    stars: Number(r.stargazers_count) || 0,
    language: typeof r.language === 'string' ? r.language.slice(0, 40) : null,
    pushedAt: typeof r.pushed_at === 'string' ? r.pushed_at : null,
  };
}

/** Add what Upfund knows: the project already linked to each repo, and the suggested create input. */
export function withChoices(repos: Repo[]): RepoChoice[] {
  const rows = db.prepare('SELECT slug, repo_url FROM projects').all() as { slug: string; repo_url: string | null }[];
  const linked = new Map(rows.filter((r) => r.repo_url).map((r) => [repoKey(r.repo_url), r.slug]));
  const taken = new Set(rows.map((r) => r.slug));
  return repos.map((r) => {
    const slug = slugOf(r.name) || 'project';
    const tagline = oneLine(r.description);
    return {
      ...r,
      project: linked.get(r.fullName.toLowerCase()) ?? null,
      suggested: { slug, name: r.name, ...(tagline ? { tagline } : {}), repoUrl: r.url, ...(r.homepage ? { siteUrl: r.homepage } : {}), slugTaken: taken.has(slug) },
    };
  });
}

// ─── The public lookup (no sign-in) ─────────────────────────────────────────────────────────────

export interface Account {
  login: string;
  type: 'User' | 'Organization';
  /** The account's display name: its owner's words. */
  name: string | null;
  publicRepos: number;
  url: string;
}

interface Cached {
  account: Account | null;
  repos: Repo[];
}

const cacheKey = (login: string) => `github:public:${login.toLowerCase()}`;
function cached(login: string): Cached | null {
  const row = db.prepare('SELECT value, fetched_at FROM cache WHERE key = ?').get(cacheKey(login)) as { value: string; fetched_at: string } | undefined;
  if (!row) return null;
  const v = JSON.parse(row.value) as Cached;
  const age = Date.now() - Date.parse(row.fetched_at);
  return age < (v.account ? FRESH_MS : MISSING_MS) ? v : null;
}
function remember(login: string, v: Cached) {
  db.prepare('INSERT INTO cache (key, value, fetched_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, fetched_at = excluded.fetched_at').run(
    cacheKey(login),
    JSON.stringify(v),
    new Date().toISOString(),
  );
}

async function fetchAccount(login: string): Promise<Cached> {
  const user = await github<{ login: string; type: string; name: string | null; public_repos: number }>(`/users/${login}`, { kind: 'public' });
  if (user.status === 404) return { account: null, repos: [] };
  // The login as GitHub spells it (case), checked again before it is used in anything we build.
  const canonical = /^[A-Za-z0-9-]{1,39}$/.test(String(user.json.login)) ? String(user.json.login) : login;
  const account: Account = {
    login: canonical,
    type: user.json.type === 'Organization' ? 'Organization' : 'User',
    name: cleanText(user.json.name ?? '', { max: 100 }).text.slice(0, 100) || null,
    publicRepos: Number(user.json.public_repos) || 0,
    url: `https://github.com/${canonical}`,
  };
  const list = await github<GitHubRepo[]>(`/users/${login}/repos?per_page=100&sort=pushed`, { kind: 'public' });
  const repos = (Array.isArray(list.json) ? list.json : []).map((r) => toRepo(r, canonical)).filter((r): r is Repo => r !== null);
  return { account, repos };
}

export interface Lookup {
  account: Account;
  repos: RepoChoice[];
  /** The repo the input named, when it named one. */
  picked: string | null;
  /** True when the account has more public repos than were listed (the 100 most recently pushed). */
  partial: boolean;
  cached: boolean;
  rateLimit: RateLimit | null;
}

/** An account's public repos, the named one first when the input named a repo. */
export async function lookupPublic(ref: GitHubRef): Promise<Lookup> {
  let hit = cached(ref.owner);
  const fromCache = Boolean(hit);
  if (!hit) {
    hit = await fetchAccount(ref.owner);
    remember(ref.owner, hit);
  }
  if (!hit.account) throw new CoreError(404, 'github_account_not_found', { login: ref.owner, hint: 'No GitHub user or organisation by that name (or it has no public profile).' });
  const account = hit.account;
  let repos = hit.repos;
  let picked: string | null = null;
  if (ref.repo) {
    const want = ref.repo.toLowerCase();
    let found = repos.find((r) => r.name.toLowerCase() === want);
    if (!found) {
      const one = await github<GitHubRepo>(`/repos/${account.login}/${ref.repo}`, { kind: 'public' });
      const r = one.status === 404 ? null : toRepo(one.json, account.login);
      if (!r) throw new CoreError(404, 'github_repo_not_found', { repo: `${account.login}/${ref.repo}`, hint: 'No public repo by that name. A private repo shows up once GitHub is connected.' });
      found = r;
      repos = [r, ...repos];
      remember(ref.owner, { account, repos });
    }
    picked = found.fullName;
    repos = [found, ...repos.filter((r) => r !== found)];
  }
  return { account, repos: withChoices(repos), picked, partial: account.publicRepos > hit.repos.length, cached: fromCache, rateLimit: rateLimitOf('public') };
}
