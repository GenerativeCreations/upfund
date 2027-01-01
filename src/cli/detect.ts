/**
 * What `upfund init` can tell about the repo it runs in, without the network: its GitHub remote
 * (github.com only) and, if there is one, package.json's name, description and homepage. From
 * those it suggests a `projects.create` input. The files are the maintainer's own; the result is
 * still only a proposal they confirm with one click.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homepageOf, parseGitHub, repoUrl, slugOf } from '../github/names';

export interface Detected {
  /** owner/repo of the github.com remote, if any. */
  github: { owner: string; repo: string; remote: string } | null;
  /** Remotes seen that aren't on github.com (named, never followed). */
  otherRemotes: string[];
  pkg: { name?: string; description?: string; homepage?: string } | null;
  /** The `projects.create` input this suggests, when there is a GitHub remote. */
  suggested: { slug: string; name: string; tagline?: string; repoUrl: string; siteUrl?: string } | null;
}

/** `git remote -v`, as name → fetch URL. Empty outside a git repo, or without git. */
function remotes(cwd: string): Map<string, string> {
  let out = '';
  try {
    out = execFileSync('git', ['-C', cwd, 'remote', '-v'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return new Map();
  }
  const m = new Map<string, string>();
  for (const line of out.split('\n')) {
    const [name, url, kind] = line.split(/\s+/);
    if (name && url && kind === '(fetch)' && !m.has(name)) m.set(name, url);
  }
  return m;
}

const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().replace(/\s+/g, ' ').slice(0, max) : undefined);

export function detectRepo(cwd: string): Detected {
  const all = remotes(cwd);
  // origin first, then any other remote on github.com.
  const ordered = [...all.entries()].sort(([a], [b]) => (a === 'origin' ? -1 : b === 'origin' ? 1 : 0));
  let github: Detected['github'] = null;
  const otherRemotes: string[] = [];
  for (const [name, url] of ordered) {
    const ref = parseGitHub(url);
    if (ref?.repo && !github) github = { owner: ref.owner, repo: ref.repo, remote: name };
    else if (!ref?.repo) otherRemotes.push(name);
  }

  let pkg: Detected['pkg'] = null;
  const file = join(cwd, 'package.json');
  if (existsSync(file)) {
    try {
      const j = JSON.parse(readFileSync(file, 'utf8'));
      pkg = { name: str(j.name, 214), description: str(j.description, 400), homepage: str(j.homepage, 300) };
    } catch {
      pkg = null;
    }
  }

  let suggested: Detected['suggested'] = null;
  if (github) {
    // A package name without its npm scope reads better as a project name; the slug follows the repo.
    const name = (pkg?.name?.replace(/^@[^/]+\//, '') || github.repo).slice(0, 80);
    const tagline = pkg?.description ? (pkg.description.length > 200 ? pkg.description.slice(0, 199) + '…' : pkg.description) : undefined;
    const site = homepageOf(pkg?.homepage);
    // npm's "homepage" is often just the repo's README; that's already the repository link.
    const siteUrl = site && parseGitHub(site)?.repo ? undefined : (site ?? undefined);
    suggested = { slug: slugOf(github.repo) || 'project', name, ...(tagline ? { tagline } : {}), repoUrl: repoUrl(github.owner, github.repo), ...(siteUrl ? { siteUrl } : {}) };
  }
  return { github, otherRemotes, pkg, suggested };
}
