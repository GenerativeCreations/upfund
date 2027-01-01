/**
 * The one door to GitHub's REST API. Callers pass a path they built from checked names
 * (names.ts); this module joins it to the configured API origin and refuses anything that would
 * leave it. It never follows a URL taken from a request or a response.
 *
 *   UPFUND_GITHUB_API  the API origin (default https://api.github.com; tests point it at a fake)
 *   UPFUND_GITHUB_WEB  the website origin, for the App-creation form and install links (default https://github.com)
 *
 * Requests carry a neutral User-Agent and never the maintainer's name, email or handle.
 */
import { CoreError } from '../core';
import { isProduction } from '../config';

const USER_AGENT = 'upfund';
const TIMEOUT_MS = 8000;

function origin(name: 'UPFUND_GITHUB_API' | 'UPFUND_GITHUB_WEB', fallback: string) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const u = new URL(raw);
  // An override is for tests and GitHub Enterprise; in production it must still be https.
  if (u.protocol !== 'https:' && (isProduction() || u.protocol !== 'http:')) throw new Error(`${name} must be an https origin`);
  return u.origin;
}
export const apiOrigin = () => origin('UPFUND_GITHUB_API', 'https://api.github.com');
export const webOrigin = () => origin('UPFUND_GITHUB_WEB', 'https://github.com');

/** What GitHub said about the caller's budget on its last answer (per credential kind). */
export interface RateLimit {
  limit: number;
  remaining: number;
  /** When the budget refills. */
  resetAt: string;
}
const budgets = new Map<string, RateLimit & { blockedUntil?: number }>();
export const rateLimitOf = (kind: string): RateLimit | null => {
  const b = budgets.get(kind);
  return b ? { limit: b.limit, remaining: b.remaining, resetAt: b.resetAt } : null;
};
/** What background reads leave of GitHub's 60 public lookups an hour, for a maintainer importing a repo. */
export const RESERVE = 10;
/** Is the public budget down to the reserve? (Unknown until GitHub's first answer.) */
export const publicBudgetLow = () => {
  const rl = rateLimitOf('public');
  return Boolean(rl && rl.remaining <= RESERVE && Date.parse(rl.resetAt) > Date.now());
};
/** Tests: forget what GitHub said (a fresh process starts with nothing). */
export const resetBudgets = () => budgets.clear();

function note(kind: string, res: Response) {
  const limit = Number(res.headers.get('x-ratelimit-limit'));
  const remaining = Number(res.headers.get('x-ratelimit-remaining'));
  const reset = Number(res.headers.get('x-ratelimit-reset'));
  if (!Number.isFinite(limit) || !Number.isFinite(remaining) || !Number.isFinite(reset) || !res.headers.has('x-ratelimit-remaining')) return;
  budgets.set(kind, { ...budgets.get(kind), limit, remaining, resetAt: new Date(reset * 1000).toISOString() });
}

function limited(kind: string, untilMs: number): never {
  const b = budgets.get(kind);
  budgets.set(kind, { limit: b?.limit ?? 0, remaining: 0, resetAt: new Date(untilMs).toISOString(), blockedUntil: untilMs });
  throw new CoreError(429, 'github_rate_limited', {
    resetAt: new Date(untilMs).toISOString(),
    hint:
      kind === 'public'
        ? 'GitHub allows 60 lookups an hour without signing in, and this server has used them. Try again after resetAt, fill the form in by hand, or connect GitHub (installed repos have their own, larger budget).'
        : 'GitHub asked this App to slow down. Try again after resetAt.',
  });
}

export interface GitHubCall {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** 'public' (no credential), 'app' (the App's JWT) or 'installation' (an installation token). */
  kind: 'public' | 'app' | 'installation';
  /** The JWT or installation token, for the non-public kinds. */
  auth?: string;
  body?: unknown;
  /** The ETag of what we already have: an unchanged answer is a 304, which GitHub doesn't count. */
  etag?: string | null;
}

export interface GitHubAnswer<T> {
  status: number;
  json: T;
  /** GitHub's ETag for this answer (to send back as `etag` next time). */
  etag?: string | null;
}

/**
 * Call GitHub. `path` is built by the caller from checked parts, e.g. `/users/${login}/repos`.
 * Answers the parsed JSON for 2xx and 404 (the caller decides what "not found" means); refuses
 * everything else as a CoreError, and remembers a rate limit so the next call doesn't spend one.
 */
export async function github<T>(path: string, call: GitHubCall): Promise<GitHubAnswer<T>> {
  // A colon is allowed in the path (label names like upfund:held). A percent sign only as an escape
  // (a label name in a path segment), and never an encoded dot, so nothing encodes its way to `..`.
  if (!/^\/(?:[A-Za-z0-9._~\/:-]|%(?![2][Ee])[0-9A-Fa-f]{2})*(\?[A-Za-z0-9._~=&%-]*)?$/.test(path) || /(^|\/)\.\.?(\/|\?|$)/.test(path)) throw new Error(`refusing to call GitHub at ${path}`);
  const base = apiOrigin();
  const url = new URL(path, base);
  if (url.origin !== base) throw new Error('refusing to leave the GitHub API origin');

  const blocked = budgets.get(call.kind)?.blockedUntil;
  if (blocked && blocked > Date.now()) limited(call.kind, blocked);

  let res: Response;
  try {
    res = await fetch(url, {
      method: call.method ?? 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': USER_AGENT,
        ...(call.auth ? { authorization: `Bearer ${call.auth}` } : {}),
        ...(call.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(call.etag && /^(W\/)?"[\w.-]{1,100}"$/.test(call.etag) ? { 'if-none-match': call.etag } : {}),
      },
      body: call.body !== undefined ? JSON.stringify(call.body) : undefined,
    });
  } catch {
    throw new CoreError(502, 'github_unreachable', { hint: 'GitHub did not answer in time. Try again in a moment.' });
  }
  note(call.kind, res);
  if ((res.status === 403 || res.status === 429) && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after'))) {
    const retry = Number(res.headers.get('retry-after'));
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    limited(call.kind, Number.isFinite(retry) && retry > 0 ? Date.now() + retry * 1000 : Number.isFinite(reset) && reset > 0 ? reset * 1000 : Date.now() + 60_000);
  }
  const etag = res.headers.get('etag');
  if (res.status === 304) return { status: 304, json: null as T, etag: etag ?? call.etag ?? null };
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    throw new CoreError(502, 'github_bad_answer');
  }
  if (res.ok || res.status === 404) return { status: res.status, json: json as T, etag };
  // Never echo GitHub's body back: it could carry something of the credential's.
  throw new CoreError(502, 'github_error', { githubStatus: res.status });
}
