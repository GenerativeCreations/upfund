/**
 * GitHub names, parsed strictly. What a maintainer types or pastes ("nodejs", "fastify/fastify",
 * "https://github.com/nodejs/node", "git@github.com:you/lib.git") becomes an account login and
 * maybe a repo name, each checked against GitHub's own rules, or it is refused. Nothing else
 * survives: the server builds every GitHub URL itself from these two checked names (never from a
 * URL it was given), so input can't steer a request anywhere (SSRF; architecture §10c.4).
 */

/**
 * A GitHub login: letters, digits and single hyphens, 1–39 characters, not starting or ending with a
 * hyphen. (A few old accounts have double hyphens; those are allowed too. Nothing else is.)
 */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
/** A repository name: letters, digits, `.`, `_` and `-`, up to 100 characters, and never `.` or `..`. */
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

export const isLogin = (s: string) => LOGIN.test(s);
export const isRepoName = (s: string) => REPO.test(s) && s !== '.' && s !== '..';

export interface GitHubRef {
  owner: string;
  repo?: string;
}

/** Hosts that are GitHub.com itself. Nothing that merely contains "github.com". */
const HOSTS = new Set(['github.com', 'www.github.com']);

function fromParts(owner: string | undefined, repo: string | undefined): GitHubRef | null {
  if (!owner || !isLogin(owner)) return null;
  if (repo === undefined || repo === '') return { owner };
  const name = repo.replace(/\.git$/i, '');
  return isRepoName(name) ? { owner, repo: name } : null;
}

/**
 * A username or organisation, `owner/repo`, a github.com link, or a git remote on github.com.
 * Anything else answers null: another host, credentials or a port in the link, odd characters.
 */
export function parseGitHub(input: unknown): GitHubRef | null {
  const s = String(input ?? '').trim();
  if (!s || s.length > 300 || /[\s\u0000-\u001f\u007f]/.test(s)) return null;
  if (LOGIN.test(s)) return { owner: s };
  const short = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(s);
  if (short) return fromParts(short[1], short[2]);
  // scp-style git remote: git@github.com:owner/repo(.git)
  const scp = /^git@github\.com:([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)\/?$/i.exec(s);
  if (scp) return fromParts(scp[1], scp[2]);

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (!['https:', 'http:', 'ssh:', 'git:', 'git+ssh:'].includes(url.protocol)) return null;
  if (!HOSTS.has(url.hostname.toLowerCase()) || url.port) return null;
  // ssh://git@github.com/… carries the conventional "git" user; nothing else may carry credentials.
  if (url.password || (url.username && !(url.username === 'git' && url.protocol !== 'https:' && url.protocol !== 'http:'))) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  // github.com/orgs/<org>[/…] is an organisation's page.
  if (parts[0]?.toLowerCase() === 'orgs') return fromParts(parts[1], undefined);
  return fromParts(parts[0], parts[1]);
}

/** The one repository URL form Upfund stores and compares: https://github.com/<owner>/<repo>. */
export const repoUrl = (owner: string, repo: string) => `https://github.com/${owner}/${repo}`;

/** A stored link, as a key for "is this repo already a project?" (case-insensitive, like GitHub). */
export function repoKey(url: unknown): string | null {
  const r = parseGitHub(url);
  return r?.repo ? `${r.owner}/${r.repo}`.toLowerCase() : null;
}

/** "My Cool Lib!" → "my-cool-lib": Upfund's slug rules (lowercase, digits, dashes; 63 at most). */
export const slugOf = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/, '');

/** A homepage becomes a link on a public page: http(s) only, or a bare domain given https. */
export function homepageOf(raw: unknown): string | null {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 300) return null;
  if (/^https?:\/\/[^\s<>"]+$/i.test(s)) return s;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/[^\s<>"]*)?$/i.test(s)) return `https://${s}`;
  return null;
}
